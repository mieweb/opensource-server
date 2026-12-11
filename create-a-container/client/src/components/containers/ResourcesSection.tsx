import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Spinner,
  useToast,
} from '@mieweb/ui';
import { Save } from 'lucide-react';
import { api, ApiError } from '@/lib/api';
import { keys, queries } from '@/lib/queries';
import { useSession } from '@/lib/auth';
import { RESOURCE_DEFAULTS, formatIdleTime } from '@/lib/resources';
import type { EffectiveResources, ResourceRequest } from '@/lib/types';
import { ResourceValueInput } from './ResourceValueInput';

const RESOURCE_OPTIONS = [
  {
    key: 'memory',
    label: 'RAM',
    unit: 'MB',
    step: 1024,
    min: 256,
    presets: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768],
  },
  {
    key: 'swap',
    label: 'Swap',
    unit: 'MB',
    step: 1024,
    min: 0,
    presets: [0, 512, 1024, 2048, 4096, 8192, 16384],
  },
  { key: 'cpus', label: 'CPUs', unit: '', step: 1, min: 1, presets: [1, 2, 4, 8, 16, 32] },
  {
    key: 'rootfs',
    label: 'RootFS Storage',
    unit: 'GB',
    step: 10,
    min: 5,
    presets: [5, 10, 20, 50, 100, 200, 500],
  },
  {
    key: 'idleTime',
    label: 'Idle shutdown',
    unit: 'hours',
    step: 1,
    min: 0,
    presets: [0, 1, 4, 8, 24, 72, 168, 336, 720],
  },
] as const;

/** Display value for a resource row; idleTime reads as "Never" / "3 days". */
function formatResource(key: keyof EffectiveResources, value: number, unit: string): string {
  if (key === 'idleTime') return formatIdleTime(value);
  return unit ? `${value} ${unit}` : `${value}`;
}

interface ResourcesSectionProps {
  siteId: string;
  hostname: string;
  username?: string;
  /**
   * The container's owner (uid). When set and different from the session user
   * (i.e. the viewer is a collaborator on a shared container), resource
   * requests are disabled — requests are keyed to the requesting user, so only
   * the owner's requests can apply to the container.
   */
  owner?: string;
  isNewContainer?: boolean;
  sectionCardClass: string;
  sectionHeaderClass: string;
  sectionContentClass: string;
}

export function ResourcesSection({
  siteId,
  hostname,
  username,
  owner,
  isNewContainer,
  sectionCardClass,
  sectionHeaderClass,
  sectionContentClass,
}: ResourcesSectionProps) {
  const { data: session } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const currentUser = username || session?.user || '';
  const isOwner = !owner || owner === session?.user;
  const [pendingNote, setPendingNote] = useState<string | null>(null);

  const { data: effective, isLoading } = useQuery({
    queryKey: keys.effectiveResources(siteId, hostname, currentUser),
    queryFn: () => queries.getEffectiveResources(siteId, hostname, currentUser),
    enabled: !!siteId && !!hostname && !!currentUser && isOwner,
  });

  const [editingResource, setEditingResource] = useState<string | null>(null);
  const [editValue, setEditValue] = useState<number>(0);
  const [comment, setComment] = useState('');

  const mutation = useMutation({
    mutationFn: (payload: { resourceType: string; value: number; comment: string }) =>
      api.post<ResourceRequest>('/api/v1/resource-requests', {
        siteId: parseInt(siteId, 10),
        hostname,
        resourceType: payload.resourceType,
        value: payload.value,
        comment: payload.comment || undefined,
      }),
    onSuccess: (result) => {
      if (result.status === 'approved') {
        toast.success('Resource updated (auto-approved)');
        setPendingNote(null);
      } else {
        toast.success('Resource request submitted for admin approval');
        if (isNewContainer) {
          setPendingNote(
            'This container will be created with default resources. Once your request is approved, the updated value will apply automatically.',
          );
        }
      }
      setEditingResource(null);
      setComment('');
      qc.invalidateQueries({ queryKey: keys.effectiveResources(siteId, hostname, currentUser) });
      qc.invalidateQueries({ queryKey: keys.resourceRequestCount() });
    },
    onError: (err: ApiError) => {
      const detail = Object.values(err.fields || {}).join('; ');
      toast.error(detail ? `${err.message} — ${detail}` : err.message);
    },
  });

  const resources = effective || RESOURCE_DEFAULTS;

  if (!hostname) {
    return (
      <Card padding="none" className={sectionCardClass}>
        <CardHeader className={sectionHeaderClass}>
          <CardTitle className="text-base">Resources</CardTitle>
        </CardHeader>
        <CardContent className={sectionContentClass}>
          <p className="text-sm text-muted-foreground">
            Enter a hostname to configure resources.
          </p>
        </CardContent>
      </Card>
    );
  }

  if (isLoading) {
    return (
      <Card padding="none" className={sectionCardClass}>
        <CardHeader className={sectionHeaderClass}>
          <CardTitle className="text-base">Resources</CardTitle>
        </CardHeader>
        <CardContent className={sectionContentClass}>
          <div className="flex justify-center py-4">
            <Spinner size="sm" />
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card padding="none" className={sectionCardClass}>
      <CardHeader className={sectionHeaderClass}>
        <CardTitle className="text-base">Resources</CardTitle>
      </CardHeader>
      <CardContent className={sectionContentClass}>
        <p className="text-xs text-muted-foreground">
          Resource allocations for this container. Changes above the default require admin approval.
        </p>
        <p className="text-xs text-muted-foreground">
          Idle shutdown stops the container after that long without traffic through the proxy
          (SSH and direct connections don&apos;t count). Values from 1 to {RESOURCE_DEFAULTS.idleTime} hours
          are auto-approved; higher values or Never require review unless you are an admin.
        </p>
        {!isOwner && (
          <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            Only owners can make resource requests on their containers.
          </p>
        )}
        {pendingNote && (
          <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-700/50 dark:bg-amber-900/20 dark:text-amber-300/80">
            {pendingNote}
          </p>
        )}
        <div className="grid gap-3">
          {RESOURCE_OPTIONS.map((opt) => {
            const currentValue = resources[opt.key];
            const isEditing = editingResource === opt.key;
            const isDefault = currentValue === RESOURCE_DEFAULTS[opt.key];

            return (
              <div
                key={opt.key}
                className="flex items-center gap-3 rounded-lg border border-border p-3"
              >
                <div className="flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium">{opt.label}</span>
                    {isDefault && (
                      <Badge variant="secondary" className="text-[10px]">
                        default
                      </Badge>
                    )}
                  </div>
                  {!isEditing && (
                    <span className="text-sm text-muted-foreground">
                      {formatResource(opt.key, currentValue, opt.unit)}
                    </span>
                  )}
                </div>
                {isEditing ? (
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                    <ResourceValueInput
                      label={opt.label}
                      unit={opt.unit}
                      min={opt.min}
                      step={opt.step}
                      presets={opt.presets}
                      value={editValue}
                      onChange={setEditValue}
                      formatValue={opt.key === 'idleTime' ? formatIdleTime : undefined}
                    />
                    <Input
                      placeholder="Reason (optional)"
                      size="sm"
                      value={comment}
                      onChange={(e) => setComment(e.target.value)}
                      className="w-48"
                      aria-label="Reason for request"
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      leftIcon={<Save className="size-3.5" />}
                      isLoading={mutation.isPending}
                      onClick={() =>
                        mutation.mutate({
                          resourceType: opt.key,
                          value: editValue,
                          comment,
                        })
                      }
                    >
                      Request
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setEditingResource(null);
                        setComment('');
                      }}
                    >
                      Cancel
                    </Button>
                  </div>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!isOwner}
                    onClick={() => {
                      setEditingResource(opt.key);
                      setEditValue(currentValue);
                      setComment('');
                    }}
                  >
                    Change
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      </CardContent>
    </Card>
  );
}
