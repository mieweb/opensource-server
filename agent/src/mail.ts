/**
 * The `mail` service group (issue #67): Postfix + Dovecot + OpenDKIM +
 * opensource-mail-helper (a milter, shipped as its own component under
 * /opt/opensource-server/mail-helper), rendered from the holder-only `mail`
 * section of the config snapshot.
 *
 * Lifecycle: while this agent holds the mail-host claim, the units are
 * enabled and started after each apply; when the group is turned off or the
 * claim is lost, they are stopped and disabled — configs and /var/vmail stay
 * in place. System users (vmail, opensource-mail) come from the
 * opensource-mail-helper package's maintainer scripts; the agent only
 * manages directories and files.
 *
 * Agent-managed mail state (DKIM keys, OpenDKIM tables) lives under
 * $STATE_DIRECTORY/mail, not /etc. Postfix/Dovecot/OpenDKIM daemon configs
 * remain in /etc where their packages expect them.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import {
  chownByName,
  enableAndStartServices,
  stopAndDisableServices,
  getServiceState,
  getServiceSubState,
  reloadOrRestartService,
  restartService,
} from './system';
import { applyService, renderTemplate, type ManagedService } from './apply';
import { log } from './log';
import type { AgentConfig } from './config';
import type { MailConfig, SiteConfig } from './types';

// postsrsd rewrites forwarded envelope senders so they pass SPF (Debian 13
// ships PostSRSd 1.x, tcp tables). It is a required mail binary (see
// GROUP_BINARIES) and starts before postfix, which queries it.
const MAIL_UNITS = ['opendkim', 'dovecot', 'postfix', 'opensource-mail-helper'];
const POSTSRSD_UNIT = 'postsrsd';
const SRS_FORWARD_PORT = 10001;
const SRS_REVERSE_PORT = 10002;
// Per-instance signing secret. Never shipped in an image: anyone holding a
// shared secret could forge SRS addresses (see ensurePostsrsdSecret).
const POSTSRSD_SECRET_FILE = process.env.POSTSRSD_SECRET_FILE || '/etc/postsrsd.secret';

// Paths are env-overridable for development stacks; defaults match the
// packages. Both milter sockets live inside the Postfix chroot so the
// chrooted smtpd can reach them without inet ports.
const HELPER_DIR = process.env.MAIL_HELPER_DIR || '/opt/opensource-server/mail-helper';
const HELPER_SOCKET_DIR = process.env.MAIL_HELPER_SOCKET_DIR || '/var/spool/postfix/mail-helper';
const OPENDKIM_SOCKET_DIR = process.env.OPENDKIM_SOCKET_DIR || '/var/spool/postfix/opendkim';

const VMAIL_DIR = process.env.VMAIL_DIR || '/var/vmail';
const GC_STATE_FILE = process.env.GC_STATE_FILE || path.join(VMAIL_DIR, '.gc-state.json');
const GC_RETENTION_MS = Number(process.env.GC_RETENTION_MS) > 0
  ? Number(process.env.GC_RETENTION_MS)
  : 30 * 24 * 60 * 60 * 1000;

function sh(cmd: string[]): void {
  execFileSync(cmd[0], cmd.slice(1), { stdio: 'pipe', encoding: 'utf8' });
}

/** The helper is a separate package; report it like a missing binary. */
export function missingMailHelper(): boolean {
  return !fs.existsSync(path.join(HELPER_DIR, 'src', 'index.js'));
}

/** SRS needs the mail hostname as its domain; without one postsrsd stays off. */
export function postsrsdRequired(config: SiteConfig): boolean {
  return Boolean(mailOf(config)?.hostname);
}

function mailUnits(includePostsrsd: boolean): string[] {
  return [
    ...MAIL_UNITS.slice(0, 2),
    ...(includePostsrsd ? [POSTSRSD_UNIT] : []),
    ...MAIL_UNITS.slice(2),
  ];
}

const ALL_MAIL_UNITS = mailUnits(true);

// --- render context ---------------------------------------------------------

interface CertPair { name: string; cert: string; key: string }

/** Per-domain cert material shared with nginx. Domains without both files
 * are skipped (they fall back to the fallback chain). */
function domainCerts(mail: MailConfig): CertPair[] {
  const names = new Set<string>([
    ...mail.dkim.map((k) => k.domain),
    ...mail.receiveDomains,
  ]);
  if (mail.hostname) names.add(mail.hostname);
  const pairs: CertPair[] = [];
  for (const name of [...names].sort()) {
    const cert = `/etc/ssl/certs/${name}.crt`;
    const key = `/etc/ssl/private/${name}.key`;
    if (fs.existsSync(cert) && fs.existsSync(key)) pairs.push({ name, cert, key });
  }
  return pairs;
}

function fallbackChain(mail: MailConfig): { fallbackCert: string; fallbackKey: string } {
  if (mail.hostname) {
    const cert = `/etc/ssl/certs/${mail.hostname}.crt`;
    const key = `/etc/ssl/private/${mail.hostname}.key`;
    if (fs.existsSync(cert) && fs.existsSync(key)) return { fallbackCert: cert, fallbackKey: key };
  }
  // ssl-cert package default (an agent package dependency).
  return {
    fallbackCert: '/etc/ssl/certs/ssl-cert-snakeoil.pem',
    fallbackKey: '/etc/ssl/private/ssl-cert-snakeoil.key',
  };
}

/** Agent-managed OpenDKIM material under the agent's state directory. */
function mailStateDir(agent: AgentConfig): string {
  return path.join(agent.stateDir, 'mail');
}

/** SRS settings when a mail hostname (the SRS domain — it already resolves
 * to the mail IP) is configured. */
function srsContext(mail: MailConfig) {
  if (!mail.hostname) return null;
  const domains = new Set([...mail.dkim.map((k) => k.domain), ...mail.receiveDomains, mail.hostname]);
  return {
    domain: mail.hostname,
    excludeDomains: [...domains].sort(),
    forwardPort: SRS_FORWARD_PORT,
    reversePort: SRS_REVERSE_PORT,
    secretFile: POSTSRSD_SECRET_FILE,
  };
}

/** Everything the mail templates need, derived from the snapshot + local
 * environment (cert presence, DB passwords from /etc/environment). */
export function buildMailContext(
  mail: MailConfig,
  agent: AgentConfig,
  env: NodeJS.ProcessEnv = process.env,
  enableSrs = true,
) {
  const mysql = mail.db.dialect === 'mysql' || mail.db.dialect === 'mariadb';
  const host = mail.db.host;
  // Postfix map syntax: TCP "host:port", or a unix socket path for local
  // socket auth (Postgres peer / MariaDB unix_socket — no password needed).
  const pfHosts = host
    ? (mail.db.port ? `${host}:${mail.db.port}` : host)
    : (mysql ? 'unix:/var/run/mysqld/mysqld.sock' : 'unix:/var/run/postgresql');
  const srs = enableSrs ? srsContext(mail) : null;
  return {
    mail,
    srs,
    // Inbound domains, plus the SRS domain so bounces to SRS0= addresses
    // are accepted (smtpd validates them via recipient_canonical_maps).
    acceptDomains: [...new Set([...mail.receiveDomains, ...(srs ? [srs.domain] : [])])].sort(),
    stateDir: mailStateDir(agent),
    // Milter endpoints as the chrooted smtpd resolves them (queue-dir relative).
    helperMilter: `unix:${path.posix.relative('/var/spool/postfix', path.posix.join(HELPER_SOCKET_DIR, 'milter.sock'))}`,
    opendkimMilter: `unix:${path.posix.relative('/var/spool/postfix', path.posix.join(OPENDKIM_SOCKET_DIR, 'opendkim.sock'))}`,
    opendkimSocket: `local:${path.posix.join(OPENDKIM_SOCKET_DIR, 'opendkim.sock')}`,
    certs: { ...fallbackChain(mail), domains: domainCerts(mail) },
    db: {
      prefix: mysql ? 'mysql' : 'pgsql',
      hosts: pfHosts,
      user: mail.db.postfixUser,
      password: env.MAIL_POSTFIX_DB_PASSWORD || null,
      dbname: mail.db.database ?? '',
      dovecotDriver: mysql ? 'mysql' : 'pgsql',
      dovecotHost: host || (mysql ? '/var/run/mysqld/mysqld.sock' : '/var/run/postgresql'),
      dovecotParams: { dbname: mail.db.database ?? '' },
      dovecotUser: mail.db.dovecotUser,
      dovecotPassword: env.MAIL_DOVECOT_DB_PASSWORD || null,
    },
  };
}

/** Overlay for the helper's committed config.json (see mail-helper/). */
export function buildHelperLocalConfig(mail: MailConfig, agent: AgentConfig, env: NodeJS.ProcessEnv = process.env): string {
  const mysql = mail.db.dialect === 'mysql' || mail.db.dialect === 'mariadb';
  return `${JSON.stringify({
    socket: path.posix.join(HELPER_SOCKET_DIR, 'milter.sock'),
    db: {
      dialect: mysql ? 'mysql' : 'postgres',
      host: mail.db.host,
      port: mail.db.port,
      database: mail.db.database,
      user: mail.db.postfixUser,
      password: env.MAIL_POSTFIX_DB_PASSWORD || null,
    },
    unsubscribe: {
      // One-click links point at the manager itself (it serves /u/ and is
      // never behind oauth2-proxy), so the base URL is this agent's
      // MANAGER_URL rather than a separate setting.
      baseUrl: agent.managerUrl,
      keys: mail.unsubscribe.keys,
    },
    // Submission skips Postfix's recipient_canonical_maps (master.cf
    // no_address_mappings), so the helper reverses replies to our SRS
    // addresses itself through PostSRSd's reverse table.
    srs: mail.hostname
      ? { host: '127.0.0.1', port: SRS_REVERSE_PORT, domain: mail.hostname }
      : null,
  }, null, 2)}\n`;
}

// --- managed services --------------------------------------------------------

/** Mail is managed only while this agent holds the claim. */
// Mail names reach a shell-sourced file (/etc/default/postsrsd), line-based
// daemon configs (main.cf) and cert paths, so only plain DNS names are used.
const DNS_NAME = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

export function isDnsName(name: unknown): name is string {
  return typeof name === 'string' && DNS_NAME.test(name);
}

function validName(name: unknown): boolean {
  if (isDnsName(name)) return true;
  log.warn(`mail: ignoring invalid domain name ${JSON.stringify(name)}`);
  return false;
}

/** The snapshot's mail section with any name that isn't a DNS name dropped
 * (an invalid hostname is treated as unset). Every render goes through this. */
function mailOf(config: SiteConfig): MailConfig | null {
  const mail = config.mail;
  if (!mail) return null;
  return {
    ...mail,
    hostname: mail.hostname && validName(mail.hostname) ? mail.hostname : null,
    receiveDomains: (mail.receiveDomains ?? []).filter(validName),
    dkim: (mail.dkim ?? []).filter((key) => validName(key.domain)),
  };
}

/** Which state to report for postfix (exported for tests). Debian <= 12 runs
 * the real daemon on the postfix@- instance behind a RemainAfterExit
 * postfix.service wrapper — the wrapper reads active (exited) even when the
 * MTA is down. Debian 13 runs master directly in postfix.service and leaves
 * postfix@- inactive. Prefer the instance when it reports anything
 * meaningful; trust postfix.service only when it actually has a running
 * main process. */
export function pickPostfixState(instance: string, mainActive: string, mainSub: string): string {
  if (instance !== 'inactive' && instance !== 'unknown') return instance;
  if (mainActive === 'active' && mainSub === 'running') return 'active';
  return instance;
}

async function postfixReportedState(): Promise<string> {
  const [instance, mainActive, mainSub] = await Promise.all([
    getServiceState('postfix@-'),
    getServiceState('postfix'),
    getServiceSubState('postfix'),
  ]);
  return pickPostfixState(instance, mainActive, mainSub);
}

export const mailServices: ManagedService[] = [
  {
    unit: 'opendkim',
    group: 'mail',
    async render(config, agent) {
      const mail = mailOf(config);
      if (!mail) return null;
      const context = buildMailContext(mail, agent);
      const files = [
        { dest: '/etc/opendkim.conf', content: await renderTemplate('mail/opendkim.conf.ejs', context) },
        { dest: path.join(context.stateDir, 'opendkim-keytable'), content: await renderTemplate('mail/opendkim-keytable.ejs', context) },
        { dest: path.join(context.stateDir, 'opendkim-signingtable'), content: await renderTemplate('mail/opendkim-signingtable.ejs', context) },
      ];
      // Private keys never serialized anywhere else on this host.
      for (const k of mail.dkim) {
        files.push({
          dest: path.join(context.stateDir, 'dkim', `${k.domain}.private`),
          content: k.privateKey,
          mode: 0o600,
          owner: 'opendkim:opendkim',
        } as (typeof files)[number]);
      }
      return files;
    },
    test: ['opendkim', '-n'],
    reload() {
      return restartService('opendkim');
    },
  },
  {
    unit: 'dovecot',
    group: 'mail',
    async render(config, agent) {
      const mail = mailOf(config);
      if (!mail) return null;
      const context = buildMailContext(mail, agent);
      return [{
        dest: '/etc/dovecot/dovecot.conf',
        content: await renderTemplate('mail/dovecot.conf.ejs', context),
        // Embeds the mail_dovecot DB password when TCP auth is used.
        mode: 0o600,
      }];
    },
    test: ['doveconf', '-n'],
    async reload() {
      await reloadOrRestartService('dovecot');
      // Flush cached credentials so disables/rotations apply immediately.
      try {
        sh(['doveadm', 'auth', 'cache', 'flush']);
      } catch {
        /* dovecot still starting — the cache is empty anyway */
      }
    },
  },
  {
    unit: 'postsrsd',
    group: 'mail',
    async render(config, agent) {
      const mail = mailOf(config);
      if (!mail) return null;
      const context = buildMailContext(mail, agent);
      if (!context.srs) return null;
      return [{ dest: '/etc/default/postsrsd', content: await renderTemplate('mail/postsrsd.default.ejs', context) }];
    },
    // The launcher reads /etc/default/postsrsd only at start.
    reload() {
      return restartService('postsrsd');
    },
  },
  {
    unit: 'postfix',
    group: 'mail',
    status: postfixReportedState,
    async render(config, agent, options) {
      const mail = mailOf(config);
      if (!mail) return null;
      const context = buildMailContext(mail, agent, process.env, !options?.disableSrs);
      const files = [
        { dest: '/etc/postfix/main.cf', content: await renderTemplate('mail/postfix-main.cf.ejs', context) },
        { dest: '/etc/postfix/master.cf', content: await renderTemplate('mail/postfix-master.cf.ejs', context) },
        { dest: '/etc/postfix/vdomains', content: await renderTemplate('mail/postfix-vdomains.ejs', context) },
        { dest: '/etc/postfix/sni_map', content: await renderTemplate('mail/postfix-sni-map.ejs', context), mode: 0o600 },
        // Read by the unchrooted proxymap (runs as postfix), not by root.
        { dest: '/etc/postfix/sql/senders.cf', content: await renderTemplate('mail/postfix-sql-senders.cf.ejs', context), mode: 0o640, owner: 'root:postfix' },
        { dest: '/etc/postfix/sql/mailboxes.cf', content: await renderTemplate('mail/postfix-sql-mailboxes.cf.ejs', context), mode: 0o640, owner: 'root:postfix' },
        { dest: '/etc/postfix/sql/forwards.cf', content: await renderTemplate('mail/postfix-sql-forwards.cf.ejs', context), mode: 0o640, owner: 'root:postfix' },
        { dest: '/etc/postfix/sql/forward-only.cf', content: await renderTemplate('mail/postfix-sql-forward-only.cf.ejs', context), mode: 0o640, owner: 'root:postfix' },
      ];
      if (mail.relayhost?.username) {
        files.push({
          dest: '/etc/postfix/sasl_passwd',
          content: `${mail.relayhost.host} ${mail.relayhost.username}:${mail.relayhost.password ?? ''}\n`,
          mode: 0o600,
        } as (typeof files)[number]);
      }
      return files;
    },
    // Compile the SNI key+chain hash before validating.
    postWrite: [['postmap', '-F', 'hash:/etc/postfix/sni_map']],
    test: ['postfix', 'check'],
    reload() {
      return reloadOrRestartService('postfix');
    },
  },
  {
    unit: 'opensource-mail-helper',
    group: 'mail',
    async render(config, agent) {
      const mail = mailOf(config);
      if (!mail) return null;
      // The committed config.json ships defaults; the agent only writes the
      // environment-specific overlay (same split in dev and production). The
      // daemon runs with Group=postfix and reads it via that group.
      return [{
        dest: path.join(HELPER_DIR, 'config.local.json'),
        content: buildHelperLocalConfig(mail, agent),
        mode: 0o640,
        owner: 'root:postfix',
      }];
    },
    reload() {
      return restartService('opensource-mail-helper');
    },
  },
];

// --- lifecycle ---------------------------------------------------------------

/** Create the directories the mail stack needs. Idempotent; runs only when
 * this agent holds the claim. System users come from package maintainer
 * scripts (opensource-mail-helper postinst creates vmail + opensource-mail). */
export function ensureMailProvisioned(agent: AgentConfig): void {
  fs.mkdirSync(VMAIL_DIR, { recursive: true });
  chownByName(VMAIL_DIR, 'vmail:vmail');
  fs.chmodSync(VMAIL_DIR, 0o750);

  // Agent-managed DKIM material under $STATE_DIRECTORY/mail. Keep the
  // directories root-owned so opendkim can read through its postfix group
  // without being able to plant symlinks for the agent's atomic writes;
  // private keys are separately owned by opendkim.
  const stateDir = mailStateDir(agent);
  const dkimDir = path.join(stateDir, 'dkim');
  fs.mkdirSync(dkimDir, { recursive: true });
  for (const dir of [stateDir, dkimDir]) {
    chownByName(dir, 'root:postfix');
    fs.chmodSync(dir, 0o750);
  }

  // Milter socket dirs inside the Postfix chroot. The chrooted smtpd
  // connects as user postfix: setgid keeps the sockets group-owned by
  // postfix (OpenDKIM runs as opendkim:postfix via UserID, so no group
  // membership changes are needed anywhere).
  fs.mkdirSync(HELPER_SOCKET_DIR, { recursive: true });
  chownByName(HELPER_SOCKET_DIR, 'opensource-mail:postfix');
  fs.chmodSync(HELPER_SOCKET_DIR, 0o2750);
  fs.mkdirSync(OPENDKIM_SOCKET_DIR, { recursive: true });
  chownByName(OPENDKIM_SOCKET_DIR, 'opendkim:postfix');
  fs.chmodSync(OPENDKIM_SOCKET_DIR, 0o2750);

  ensurePostsrsdSecret();
}

/** Create the PostSRSd secret if missing; an existing one (e.g. from the
 * Debian postinst on a package install) is kept so SRS addresses already in
 * flight stay valid. The manager image deletes its build-time copy. */
export function ensurePostsrsdSecret(file: string = POSTSRSD_SECRET_FILE): void {
  try {
    // 'wx' = O_CREAT|O_EXCL: never follows or replaces an existing path.
    fs.writeFileSync(file, `${crypto.randomBytes(32).toString('base64')}\n`, { mode: 0o600, flag: 'wx' });
    log.info(`mail: generated PostSRSd secret ${file}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
}

/** True when the last apply ran PostSRSd but it is no longer active. A
 * cached ETag would otherwise 304 every run and never restart it while
 * Postfix's SRS lookups fail. */
export async function postsrsdDown(srsActive: boolean): Promise<boolean> {
  return srsActive && (await getServiceState(POSTSRSD_UNIT)) !== 'active';
}

/** Enable+start the mail units while holding the claim; stop+disable them
 * otherwise (configs and /var/vmail are left in place). The shutdown path
 * only runs when THIS agent started the units (state.mailManaged) — a
 * host's own unrelated postfix/dovecot must never be touched. Returns the
 * new mailManaged value for the caller to persist. */
export async function syncMailUnits(
  config: SiteConfig,
  mailManaged: boolean,
  agent: AgentConfig,
): Promise<{ mailManaged: boolean; postsrsdAvailable: boolean; success: boolean }> {
  if (config.mail) {
    const usePostsrsd = postsrsdRequired(config);
    if (!usePostsrsd) await stopAndDisableServices([POSTSRSD_UNIT]);
    let postsrsdFailed = false;
    let postfixCanStart = true;
    for (const unit of mailUnits(usePostsrsd)) {
      if (unit === 'postfix' && !postfixCanStart) continue;
      try {
        await enableAndStartServices([unit]);
      } catch (err) {
        if (unit !== POSTSRSD_UNIT) throw err;
        postsrsdFailed = true;
        log.error(`mail: postsrsd failed to start: ${(err as Error).message}`);

        if (usePostsrsd) {
          const postfix = mailServices.find((service) => service.unit === 'postfix');
          let srsDisabled = false;
          try {
            srsDisabled = !!postfix
              && await applyService(postfix, config, agent, { disableSrs: true }) === 'success';
          } catch (applyErr) {
            log.error(`mail: could not disable Postfix SRS maps: ${(applyErr as Error).message}`);
          }
          if (!srsDisabled) {
            postfixCanStart = false;
            await stopAndDisableServices(['postfix']);
            log.error('mail: could not disable Postfix SRS maps; leaving postfix stopped');
          }
        }
      }
    }
    return { mailManaged: true, postsrsdAvailable: !postsrsdFailed, success: !postsrsdFailed };
  }
  if (!mailManaged) return { mailManaged: false, postsrsdAvailable: true, success: true };
  if (config.mailStatus) {
    log.info(`mail: not the mail host (${config.mailStatus}); stopping the units this agent started`);
  }
  await stopAndDisableServices(ALL_MAIL_UNITS);
  return { mailManaged: false, postsrsdAvailable: true, success: true };
}

/** Stop the stack when the `mail` group itself is disabled — again only
 * when this agent started it, and only when something is actually running,
 * so nothing is churned on agents that never ran mail. */
export async function stopMailUnitsIfRunning(): Promise<void> {
  const states = await Promise.all(ALL_MAIL_UNITS.map((unit) => getServiceState(unit)));
  if (states.some((state) => state === 'active' || state === 'activating')) {
    log.info('mail: service group disabled but units are running; stopping them');
    await stopAndDisableServices(ALL_MAIL_UNITS);
  }
}

/** Remove Maildirs of deleted accounts after a retention window. A dir is
 * eligible once its account id stops appearing in the snapshot's mailboxIds;
 * first-missing timestamps persist in /var/vmail/.gc-state.json. */
export function gcMailboxes(mail: MailConfig, now = Date.now()): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(VMAIL_DIR).filter((e) => !e.startsWith('.'));
  } catch {
    return;
  }
  let gcState: Record<string, number> = {};
  try {
    gcState = JSON.parse(fs.readFileSync(GC_STATE_FILE, 'utf8'));
  } catch {
    /* first run or corrupt state — rebuild from scratch */
  }
  const known = new Set(mail.mailboxIds);
  const next: Record<string, number> = {};
  for (const entry of entries) {
    if (known.has(entry)) continue;
    const firstMissing = gcState[entry] ?? now;
    if (now - firstMissing >= GC_RETENTION_MS) {
      log.info(`mail: removing mailbox of deleted account ${entry}`);
      fs.rmSync(path.join(VMAIL_DIR, entry), { recursive: true, force: true });
    } else {
      next[entry] = firstMissing;
    }
  }
  fs.writeFileSync(GC_STATE_FILE, JSON.stringify(next, null, 2));
}
