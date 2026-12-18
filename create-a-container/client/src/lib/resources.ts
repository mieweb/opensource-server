import type {
  EffectiveResources, MailResourceType, RequestType, ResourceRequest, ResourceType,
} from './types';

/** Mirrors ResourceRequest.RESOURCE_DEFAULTS on the server. */
export const RESOURCE_DEFAULTS: EffectiveResources = {
  memory: 8192,
  swap: 0,
  cpus: 4,
  rootfs: 50,
  idleTime: 72,
};

export const RESOURCE_LABELS: Record<ResourceType, string> = {
  memory: 'RAM',
  swap: 'Swap',
  cpus: 'CPU',
  rootfs: 'Storage',
  idleTime: 'Idle shutdown',
};

/** Email account requests start from the send-limit baseline (server:
 *  utils/mail-account.js) and headers on (1). */
const MAIL_RESOURCE_DEFAULTS: Record<MailResourceType, number> = {
  mail_hourly: 10,
  mail_daily: 100,
  mail_unsubscribe: 1,
};

const MAIL_RESOURCE_LABELS: Record<MailResourceType, string> = {
  mail_hourly: 'Email / hour',
  mail_daily: 'Email / day',
  mail_unsubscribe: 'Unsubscribe headers',
};

/** Defaults and labels for every request type, container or email account. */
export const REQUEST_DEFAULTS: Record<RequestType, number> = { ...RESOURCE_DEFAULTS, ...MAIL_RESOURCE_DEFAULTS };
export const REQUEST_LABELS: Record<RequestType, string> = { ...RESOURCE_LABELS, ...MAIL_RESOURCE_LABELS };

/** Recipients per window; null is unlimited. */
export function formatSendLimit(value: number | null, per: 'hour' | 'day'): string {
  return value === null ? 'Unlimited' : `${value.toLocaleString()}/${per}`;
}

/** What a request changes: a container hostname or an email address. */
export function requestTarget(req: ResourceRequest): string {
  if (req.mailAccount) return `${req.mailAccount.localPart}@${req.mailAccount.domain?.name ?? '?'}`;
  return req.hostname ?? '—';
}

/** idleTime value that exempts a container from idle shutdown. */
export const IDLE_TIME_NEVER = 0;

/** Idle-shutdown threshold in hours -> "Never", "8 hours", "3 days". */
export function formatIdleTime(hours: number): string {
  if (hours === IDLE_TIME_NEVER) return 'Never';
  if (hours % 24 === 0) {
    const days = hours / 24;
    return `${days} ${days === 1 ? 'day' : 'days'}`;
  }
  return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
}

/** Compact value for request tables, e.g. "8.0GB", "50GB", "3 days". */
export function formatResourceValue(type: string, value: number): string {
  if (type === 'memory' || type === 'swap') {
    return value >= 1024 ? `${(value / 1024).toFixed(1)}GB` : `${value}MB`;
  }
  if (type === 'rootfs') return `${value}GB`;
  if (type === 'idleTime') return formatIdleTime(value);
  if (type === 'mail_hourly') return formatSendLimit(value, 'hour');
  if (type === 'mail_daily') return formatSendLimit(value, 'day');
  if (type === 'mail_unsubscribe') return value === 1 ? 'On' : 'Off';
  return `${value}`;
}
