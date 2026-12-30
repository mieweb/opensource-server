import type { EffectiveResources, ResourceType } from './types';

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
  // Email send-limit requests store "unlimited" as 0.
  if ((type === 'mail_hourly' || type === 'mail_daily') && value === 0) return 'Unlimited';
  return `${value}`;
}
