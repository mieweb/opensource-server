/**
 * Typed resource models matching /api/v1 response shapes.
 * Keep in sync with the serializers in routers/api/v1/*.
 */

export interface Site {
  id: number;
  name: string;
  internalDomain: string;
  dhcpRange: string | null;
  subnetMask: string | null;
  gateway: string | null;
  dnsForwarders: string | null;
  externalIp: string | null;
  nodeCount?: number;
}

export interface Node {
  id: number;
  name: string;
  nodeType: 'proxmox' | 'dummy' | 'docker';
  siteId: number;
  ipv4Address: string | null;
  apiUrl: string | null;
  tokenId: string | null;
  tlsVerify: boolean | null;
  imageStorage: string;
  volumeStorage: string;
  sharedVolumeStorage: string | null;
  networkBridge: string;
  nvidiaAvailable: boolean;
  hasSecret: boolean;
  /** Advisory warnings returned by the last create/update save (e.g. volume
   * storage not shared across the cluster). Present on save responses only. */
  warnings?: string[];
}

/** Used/total byte pair for a node hardware resource. */
export interface NodeResourceUsage {
  used: number;
  total: number;
}

/** Per-datastore usage reported by the hypervisor. */
export interface NodeStorageUsage {
  name: string;
  type: string | null;
  content: string | null;
  used: number;
  total: number;
  avail: number;
}

/**
 * Live hardware utilization for a node. `available` is false when the node has
 * no API credentials or the hypervisor could not be reached; the remaining
 * fields keep their shape so the UI can render an "unavailable" state.
 */
export interface NodeStats {
  available: boolean;
  status: string | null;
  /** CPU load as a 0..1 fraction of total capacity. */
  cpu: number | null;
  cpuCount: number | null;
  memory: NodeResourceUsage | null;
  swap: NodeResourceUsage | null;
  rootfs: NodeResourceUsage | null;
  /** Uptime in seconds. */
  uptime: number | null;
  storages: NodeStorageUsage[];
}

export interface AgentServiceStatus {
  /** systemd ActiveState: active, inactive, failed, ... */
  state: string;
  /** Outcome of the agent's last config apply for this service. */
  lastApply: 'success' | 'failure' | 'unknown';
}

/** One container's live usage sample in the per-owner usage report. */
export interface UsageContainer {
  vmid: string;
  name: string | null;
  owner: string | null;
  containerDbId: number | null;
  node: string;
  siteId: number;
  status: string | null;
  cpuUsed: number | null;
  cpuAlloc: number | null;
  memUsed: number | null;
  memAlloc: number | null;
  diskUsed: number | null;
  diskAlloc: number | null;
  diskReadBytes: number | null;
  diskWriteBytes: number | null;
  netInBytes: number | null;
  netOutBytes: number | null;
  /** Seconds since container boot. */
  uptime: number | null;
  /**
   * PSI pressure stall percentages (avg10), probed for the highest-utilization
   * containers only; null means "not probed this cycle", not "no pressure".
   */
  psiCpuSome: number | null;
  psiCpuFull: number | null;
  psiMemSome: number | null;
  psiMemFull: number | null;
  psiIoSome: number | null;
  psiIoFull: number | null;
}

/** Per-owner aggregate row (owner null = unattributed, admin-visible only). */
export interface UsageOwner {
  owner: string | null;
  containerCount: number;
  runningCount: number;
  cpuUsed: number;
  cpuAlloc: number;
  memUsed: number;
  memAlloc: number;
  diskUsed: number;
  diskAlloc: number;
  diskReadBytes: number;
  diskWriteBytes: number;
  netInBytes: number;
  netOutBytes: number;
  /** Worst PSI reading across this owner's probed containers (null = unprobed). */
  pressureMax: number | null;
  containers: UsageContainer[];
}

/** Owner-attribution problem detected during collection (admin-only). */
export interface UsageFinding {
  kind: 'drift' | 'unattributed';
  vmid: string;
  tagOwner: string | null;
  dbOwner: string | null;
}

export interface UsageReport {
  generatedAt: string;
  owners: UsageOwner[];
  /** Physical cluster capacity summed from the hypervisor node rows. */
  capacity: { cpuCores: number; memBytes: number; diskBytes: number };
  /** Admin-only. */
  findings?: UsageFinding[];
  /** Admin-only: cluster members not registered in the manager DB. */
  unknownNodeRows?: number;
}

export interface Agent {
  id: number;
  siteId: number;
  siteName: string | null;
  hostname: string;
  ipv4Address: string | null;
  services: Record<string, AgentServiceStatus> | null;
  /** Service groups the agent runs (AGENT_SERVICES), e.g. ['nginx','dnsmasq','mail']. */
  enabledServices: string[] | null;
  /** Binaries missing for the enabled groups; blocks the mail-host claim. */
  missingBinaries: string[] | null;
  /** Non-null on the single agent holding the mail-host claim. */
  mailHostSince: string | null;
  isLocal: boolean;
  hasApiKeyPin: boolean;
  lastCheckinAt: string | null;
  /** Server-computed, so it is immune to client clock drift. */
  secondsSinceCheckin: number | null;
}

export type NotificationSeverity = 'info' | 'warning' | 'critical';

/**
 * A node-side event surfaced in the notification bell. Named AppNotification to
 * avoid clashing with the DOM's global `Notification` type.
 */
export interface AppNotification {
  id: number;
  source: string;
  severity: NotificationSeverity;
  node: string | null;
  ctid: string | null;
  owner: string | null;
  action: string | null;
  message: string;
  evidence: Record<string, unknown> | null;
  eventAt: string | null;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ExternalDomain {
  id: number;
  name: string;
  acmeEmail: string | null;
  acmeDirectoryUrl: string | null;
  cloudflareApiEmail: string | null;
  siteId: number | null;
  site: { id: number; name: string } | null;
  authServer: string | null;
  hasCloudflareApiKey: boolean;
  /** Read-only mail state (issue #67) — changed via the …/mail endpoints. */
  mailEnabled: boolean;
  mailDnsVerified: boolean;
  mailMxVerified: boolean;
  mailDnsCheckedAt: string | null;
}

export interface ServiceHttp {
  id: number;
  externalHostname: string;
  externalDomainId: number;
  backendProtocol: 'http' | 'https';
  authRequired: boolean;
  authExceptions: string[];
  domain?: string;
}
export interface ServiceTransport {
  id: number;
  protocol: 'tcp' | 'udp';
  externalPort: number;
}
export interface ServiceDns {
  id: number;
  recordType: string;
  dnsName: string;
}
export interface ContainerService {
  id: number;
  type: 'http' | 'transport' | 'dns';
  internalPort: number;
  /** Proxy-reported last access (ISO datetime); null when never accessed. */
  lastAccessedAt: string | null;
  httpService: ServiceHttp | null;
  transportService: ServiceTransport | null;
  dnsService: ServiceDns | null;
}

/** A container bind-mount volume (issue #421). */
export interface Volume {
  id: number;
  name: string;
  mountPath: string;
  mode: 'ro' | 'rw';
  scope: string;
  builtin: boolean;
  status: 'pending' | 'ready' | 'failed';
  statusMessage: string | null;
  appliedAt: string | null;
}

/** A volume to attach on create/update (hostPath is derived server-side). */
export interface VolumeAttach {
  name: string;
  mountPath: string;
  mode: 'ro' | 'rw';
}

export interface Container {
  id: number;
  containerId: number | null;
  hostname: string;
  owner: string;
  /** Usernames this container is shared with (collaborators). */
  collaborators: string[];
  ipv4Address: string | null;
  macAddress: string | null;
  status: ContainerStatus;
  template: string | null;
  creationJobId: number | null;
  entrypoint: string | null;
  environmentVars: Record<string, string>;
  nvidiaRequested: boolean;
  sshPort: number | null;
  sshHost: string | null;
  httpEntries: { port: number; externalUrl: string | null }[];
  /** Max lastAccessedAt across services; null when never accessed. */
  lastAccessedAt: string | null;
  nodeName: string | null;
  nodeApiUrl: string | null;
  services: ContainerService[];
  volumes: Volume[];
  createdAt: string;
}

/**
 * Live container status resolved from Proxmox run-state + create-job state.
 * Embedded on each Container returned by the list/show/create endpoints.
 */
export type ContainerStatus =
  | 'running'
  | 'offline'
  | 'creating'
  | 'failed'
  | 'missing'
  | 'unknown';

export interface ContainerCreateResult {
  containerId: number;
  jobId: number;
  hostname: string;
  status: ContainerStatus;
}

export interface ContainerNewBootstrap {
  siteId: number;
  externalDomains: { id: number; name: string }[];
  nvidiaAvailable: boolean;
}

export interface ContainerMetadata {
  ports?: { port: number; protocol: string }[];
  httpServices?: { port: number; hostnameSuffix?: string; requireAuth?: boolean }[];
  entrypoint?: string;
  env?: Record<string, string>;
}

export interface Job {
  id: number;
  command: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
  createdAt: string;
  updatedAt: string;
  createdBy: string;
}

export interface JobStatusRow {
  id: number;
  jobId: number;
  output: string;
  createdAt: string;
}

export interface User {
  uidNumber: number;
  uid: string;
  givenName: string;
  sn: string;
  cn: string;
  mail: string;
  status: 'pending' | 'active' | 'disabled';
  groups?: { gidNumber: number; cn: string; isAdmin: boolean }[];
  isAdmin: boolean;
}

export interface Group {
  gidNumber: number;
  cn: string;
  isAdmin: boolean;
  userCount?: number;
}

export interface ApiKey {
  id: number;
  keyPrefix: string;
  description: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ApiKeyCreated extends ApiKey {
  key: string;
  warning: string;
}

/** An OAuth client (e.g. an MCP client) a user signed in to — "Authorized apps". */
export interface OAuthGrant {
  id: string;
  clientId: string;
  clientName: string;
  redirectHosts: string[];
  scope: string;
  user: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

/** A confidential OAuth client for the client_credentials grant; acts as its owner. */
export interface OAuthClient {
  id: string;
  clientId: string;
  name: string;
  owner: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface OAuthClientCreated extends OAuthClient {
  clientSecret: string;
  warning: string;
}

/** A domain mail accounts can be created on (mail enabled + DNS verified). */
export interface MailDomain {
  id: number;
  name: string;
}

export interface MailAccount {
  id: string;
  address: string | null;
  localPart: string;
  domain: { id: number; name: string; canSend: boolean; canReceive: boolean } | null;
  owner: string | null;
  description: string | null;
  enabled: boolean;
  quotaMb: number;
  unsubscribeHeaders: boolean;
  /** Addresses that receive a copy of inbound mail (max 5, sorted). */
  forwards: string[];
  /** With forwards set, also deliver to this mailbox. */
  forwardKeepCopy: boolean;
  lastRotatedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Create/rotate response — the password is returned exactly once. */
export interface MailAccountSecret extends MailAccount {
  password: string;
  connection: {
    host: string;
    username: string;
    smtp: { ports: number[] };
    imap: { ports: number[] };
  };
}

export interface MailSuppression {
  id: number;
  recipient: string;
  source: 'one-click' | 'admin';
  createdAt: string;
}

export interface MailDnsRecord {
  type: 'TXT' | 'MX';
  name: string;
  value: string;
}

/** One gate of the stored Check DNS outcome. */
export interface MailDnsGate {
  pass: boolean;
  [key: string]: unknown;
}

export interface MailDnsCheckResult {
  checkedAt: string;
  spf: MailDnsGate;
  dkim: MailDnsGate;
  dmarc: MailDnsGate;
  mx: MailDnsGate;
  ptr?: { name: string | null; forwardConfirmed: boolean };
  warnings: string[];
}

export interface MailDnsInfo {
  records: MailDnsRecord[];
  mailEnabled: boolean;
  mailDnsVerified: boolean;
  mailMxVerified: boolean;
  lastCheck: { checkedAt: string; result: MailDnsCheckResult | null } | null;
}

export interface MailHostInfo {
  agent: {
    id: number;
    siteId: number;
    siteName: string | null;
    hostname: string;
    mailHostSince: string;
    enabledServices: string[] | null;
    missingBinaries: string[] | null;
  } | null;
  mailIp: string | null;
  mailHostname: string | null;
  selfManagedSiteId: number | null;
}

export interface MailPtrInfo {
  mailIp: string | null;
  ptr: string | null;
  forwardConfirmed: boolean;
  mailHostname: string | null;
  suggestion: string | null;
}

export interface AppSettings {
  smtpUrl: string;
  smtpNoreplyAddress: string;
  netboxUrl: string;
  netboxToken: string;
  defaultContainerEnvVars: { key: string; value: string; description?: string }[];
  /** Announcement banner shown to all users. Supports [text](url) links. */
  bannerMessage: string;
  /** Max PSI probes per usage report; '' uses the server default (16), '0' disables. */
  usagePsiProbeLimit: string;
  /** Mail service (issue #67). All stored as strings; '' means unset. */
  mailHostname: string;
  mailRelayhost: string;
  mailRelayhostUsername: string;
  mailRelayhostPassword: string;
  mailSpfInclude: string;
  mailDnsCheckResolvers: string;
  mailDbHost: string;
  mailSelfManagedSiteId: string;
  mailDefaultQuotaMb: string;
  mailMessageSizeLimitMb: string;
}

export type ResourceType = 'memory' | 'swap' | 'cpus' | 'rootfs' | 'idleTime';

export interface ResourceRequest {
  id: number;
  siteId: number;
  hostname: string;
  username: string;
  requestedBy?: never;
  resourceType: ResourceType;
  value: number;
  status: 'pending' | 'approved' | 'denied';
  comment: string | null;
  adminComment: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
  updatedAt: string;
  site?: { id: number; name: string };
}

export interface EffectiveResources {
  memory: number;
  swap: number;
  cpus: number;
  rootfs: number;
  /** Hours without proxied access before an idle stop; 0 = never. */
  idleTime: number;
}
