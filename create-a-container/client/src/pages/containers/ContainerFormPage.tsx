import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useFieldArray, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import {
  Alert,
  AlertDescription,
  Button,
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
  Input,
  Modal,
  ModalBody,
  ModalClose,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  Select,
  Spinner,
  Switch,
  Textarea,
  Tooltip,
  useToast,
} from '@mieweb/ui';
import { Container, Dices, ExternalLink, Plus, Search, Trash2 } from 'lucide-react';
import { api, ApiError } from '@/lib/api';
import { keys, queries } from '@/lib/queries';
import { useSession } from '@/lib/auth';
import { FormPageHeader } from '@/components/FormPageHeader';
import { randomHostname } from '@/lib/randomHostname';
import { ResourcesSection } from '@/components/containers/ResourcesSection';
import { AddCollaboratorField, CollaboratorChips, CollaboratorsManager } from '@/components/containers/CollaboratorsManager';
import { TransferOwnership } from '@/components/containers/TransferOwnership';
import type { ContainerCreateResult, ContainerMetadata } from '@/lib/types';

function useDebouncedValue<T>(value: T, delay = 500): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(id);
  }, [value, delay]);
  return debounced;
}

const SERVICE_TYPES = [
  { value: 'http', label: 'HTTP' },
  { value: 'https', label: 'HTTPS (backend TLS)' },
  { value: 'tcp', label: 'TCP' },
  { value: 'udp', label: 'UDP' },
  { value: 'srv', label: 'DNS (SRV record)' },
];

function isHttpService(type: string) {
  return type === 'http' || type === 'https';
}

const serviceSchema = z
  .object({
    id: z.number().optional(),
    type: z.enum(['http', 'https', 'tcp', 'udp', 'srv']),
    internalPort: z.string(),
    externalPort: z.number().optional(),
    externalHostname: z.string().optional(),
    externalDomainId: z.string().optional(),
    dnsName: z.string().optional(),
    authRequired: z.boolean().optional(),
    authExceptions: z.string().optional(),
    deleted: z.boolean().optional(),
  })
  .refine(
    (s) =>
      s.deleted ||
      s.id !== undefined || // existing services keep their domain
      !isHttpService(s.type) ||
      !!s.externalDomainId,
    {
      message: 'An external domain is required for HTTP services',
      path: ['externalDomainId'],
    },
  );

const envVarSchema = z.object({ key: z.string(), value: z.string() });

// A volume attach/detach row. Existing rows carry `id` and are shown read-only
// unless flagged `detach`; new rows carry name/mountPath/mode.
const volumeSchema = z.object({
  id: z.number().optional(),
  name: z
    .string()
    .min(1, 'Required')
    .regex(
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
      'Letters, digits, dot, dash, underscore; no traversal or separators',
    ),
  mountPath: z.string().min(1, 'Required').regex(/^\//, 'Must be an absolute path'),
  mode: z.enum(['ro', 'rw']),
  builtin: z.boolean().optional(),
  detach: z.boolean().optional(),
  status: z.string().optional(),
  statusMessage: z.string().nullable().optional(),
});

const schema = z.object({
  hostname: z
    .string()
    .min(1, 'Required')
    .regex(
      /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/,
      'Only lowercase letters, digits, and hyphens; must start and end with a letter or digit (max 63 chars)',
    ),
  template: z.string().optional(),
  customTemplate: z.string().optional(),
  entrypoint: z.string().optional(),
  nvidiaRequested: z.boolean().optional(),
  restart: z.boolean().optional(),
  services: z.array(serviceSchema),
  environmentVars: z.array(envVarSchema),
  volumes: z.array(volumeSchema),
  // Usernames to share a new container with (collaborators). Existence is
  // validated server-side on submit. Unused in edit mode (live manager instead).
  collaborators: z.array(z.string()),
});
type FormData = z.infer<typeof schema>;

// Built-in templates. `definition` points to the source that defines the image
// (Dockerfile directory) so users can inspect installed packages and versions.
const COMMON_TEMPLATES = [
  {
    value: 'ghcr.io/mieweb/opensource-server/base:latest',
    label: 'Debian 13',
    definition: 'https://github.com/mieweb/opensource-server/tree/main/images/base',
  },
  {
    value: 'ghcr.io/mieweb/opensource-server/nodejs:latest',
    label: 'NodeJS 24',
    definition: 'https://github.com/mieweb/opensource-server/tree/main/images/nodejs',
  },
  {
    value: 'ghcr.io/mieweb/opensource-server/docker:latest',
    label: 'Debian 13 + Docker',
    definition: 'https://github.com/mieweb/opensource-server/tree/main/images/docker',
  },
  {
    value: 'ghcr.io/mieweb/opensource-server/docker-nodejs:latest',
    label: 'NodeJS 24 + Docker',
    definition: 'https://github.com/mieweb/opensource-server/tree/main/images/docker',
  },
  {
    value: 'ghcr.io/mieweb/ozwell-studio:latest',
    label: 'Ozwell Studio',
    definition: 'https://github.com/mieweb/ozwell-studio',
  },
];

const sectionCardClass = 'overflow-hidden shadow-sm';
const sectionHeaderClass = 'flex flex-row items-center justify-between gap-3 border-b border-border bg-muted/30 px-6 py-4';
const sectionContentClass = 'grid gap-4 px-6 py-6';

export function ContainerFormPage() {
  const { siteId, id } = useParams<{ siteId: string; id?: string }>();
  const isEdit = !!id;
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const { data: session } = useSession();

  const { data: bootstrap, isLoading: bootstrapLoading } = useQuery({
    queryKey: keys.containerBootstrap(siteId!),
    queryFn: () => queries.containerBootstrap(siteId!),
    enabled: !!siteId,
  });
  const { data: container, isLoading: containerLoading } = useQuery({
    queryKey: keys.container(siteId!, id!),
    queryFn: () => queries.getContainer(siteId!, id!),
    enabled: isEdit,
    // The form initializes once per visit. Never seed it with cached public
    // paths that have since been removed on a previous save.
    gcTime: 0,
  });
  // Collaborators get a read-only view of a shared container: the whole form is
  // disabled and the save footer hidden. The server enforces the same rule
  // (PUT is owner/admin only), so this is purely presentational.
  const isReadOnly =
    isEdit && !!container && !!session && !session.isAdmin && container.owner !== session.user;

  const { register, handleSubmit, control, reset, watch, setValue, setError, formState } = useForm<FormData>({
    resolver: zodResolver(schema),
    defaultValues: {
      services: [],
      environmentVars: [],
      volumes: [],
      collaborators: [],
      nvidiaRequested: false,
      restart: false,
    },
  });
  const services = useFieldArray({ control, name: 'services' });
  const envVars = useFieldArray({ control, name: 'environmentVars' });
  const volumes = useFieldArray({ control, name: 'volumes' });
  // Guards the one-time form initialization from the loaded container (edit).
  const initializedRef = useRef(false);

  // Default external domain for new HTTP services. The bootstrap endpoint
  // returns domains already sorted so the site's default domains come first,
  // then the first domain overall — mirroring the legacy form's selection.
  // An HTTP service must never render without a domain selected unless no
  // external domains are defined at all (then this is '' and the select is
  // empty + disabled).
  const defaultExternalDomainId = bootstrap?.externalDomains?.[0]?.id
    ? String(bootstrap.externalDomains[0].id)
    : '';
  const template = watch('template');
  const nvidiaRequested = watch('nvidiaRequested');
  const restart = watch('restart');
  const hostname = watch('hostname');
  const debouncedHostname = useDebouncedValue(hostname || '', 500);
  const customTemplate = watch('customTemplate');
  const collaborators = watch('collaborators') || [];
  const watchedEntrypoint = watch('entrypoint');
  const watchedEnvVars = watch('environmentVars');
  const watchedVolumes = watch('volumes');

  // True when the form's env vars, entrypoint, or volumes differ from the saved
  // container — the changes that only take effect after a restart (#449). Volume
  // attach/detach requires a restart to (un)mount, and the server enqueues a
  // reconfigure job for it, so surface it here too.
  const requiresRestart = useMemo(() => {
    if (!isEdit || !container) return false;
    if ((watchedEntrypoint || '') !== (container.entrypoint || '')) return true;
    const saved = new Map(Object.entries(container.environmentVars || {}));
    const current = (watchedEnvVars || []).filter((e) => e.key.trim());
    if (current.length !== saved.size) return true;
    if (current.some((e) => saved.get(e.key) !== e.value)) return true;
    // A volume was attached (a new row with no id) or detached (an existing row
    // flagged for detach) — both change the container's mounts.
    const volumeChanged = (watchedVolumes || []).some(
      (v) => (!v.id && (v.name?.trim() || v.mountPath?.trim())) || (v.id && v.detach && !v.builtin),
    );
    return volumeChanged;
  }, [isEdit, container, watchedEntrypoint, watchedEnvVars, watchedVolumes]);

  // The restart toggle follows restart-requiring edits (auto-on, so the user
  // isn't left wondering why changes didn't apply) until the user overrides
  // it manually — then their choice wins.
  const restartTouchedRef = useRef(false);
  useEffect(() => {
    if (!isEdit || restartTouchedRef.current) return;
    setValue('restart', requiresRestart);
  }, [requiresRestart, isEdit, setValue]);

  useEffect(() => {
    if (container && isEdit && !initializedRef.current) {
      // Initialize the form from the loaded container exactly once. Re-running
      // reset on every `container` change would wipe unsaved edits whenever the
      // container query refetches (e.g. after the Sharing manager adds/removes a
      // collaborator and invalidates this query).
      initializedRef.current = true;
      reset({
        hostname: container.hostname,
        template: container.template || '',
        entrypoint: container.entrypoint || '',
        nvidiaRequested: container.nvidiaRequested,
        restart: false,
        services: container.services.map((s) => ({
          id: s.id,
          type:
            s.type === 'dns'
              ? 'srv'
              : s.type === 'http'
                ? s.httpService?.backendProtocol === 'https'
                  ? 'https'
                  : 'http'
                : (s.transportService?.protocol ?? 'tcp'),
          internalPort: String(s.internalPort),
          externalPort: s.transportService?.externalPort,
          externalHostname: s.httpService?.externalHostname || '',
          externalDomainId: s.httpService ? String(s.httpService.externalDomainId) : '',
          dnsName: s.dnsService?.dnsName || '',
          authRequired: !!s.httpService?.authRequired,
          authExceptions: s.httpService?.authRequired ? s.httpService.authExceptions?.join('\n') : '',
          deleted: false,
        })),
        environmentVars: Object.entries(container.environmentVars || {}).map(([key, value]) => ({
          key,
          value,
        })),
        volumes: (container.volumes || []).map((v) => ({
          id: v.id,
          name: v.name,
          mountPath: v.mountPath,
          mode: v.mode,
          builtin: v.builtin,
          detach: false,
          status: v.status,
          statusMessage: v.statusMessage,
        })),
        collaborators: [],
      });
    }
  }, [container, isEdit, reset]);

  const [metadataMsg, setMetadataMsg] = useState<string | null>(null);
  const [nvidiaTooltipOpen, setNvidiaTooltipOpen] = useState(false);
  // Restart confirmation (issue #449): saving never restarts the container
  // until the user explicitly confirms in this modal.
  const [confirmRestartOpen, setConfirmRestartOpen] = useState(false);
  const pendingValuesRef = useRef<FormData | null>(null);
  const metadataMutation = useMutation({
    mutationFn: (image: string) => queries.containerMetadata(siteId!, image),
    onSuccess: (meta: ContainerMetadata) => {
      // Replace any services/env vars from a previous metadata load (or
      // template switch) so re-fetching never duplicates entries.
      services.replace([]);
      envVars.replace([]);
      let added = 0;
      const baseHostname = hostname || '';
      (meta.httpServices || []).forEach((svc) => {
        // External hostname defaults to the container hostname, or to
        // "<hostname>-<suffix>" when the metadata label carries a
        // hostnameSuffix (mirrors the legacy form behavior).
        const externalHostname = svc.hostnameSuffix
          ? `${baseHostname}-${svc.hostnameSuffix}`
          : baseHostname;
        services.append({
          type: 'http' as FormData['services'][number]['type'],
          internalPort: String(svc.port),
          externalHostname,
          externalDomainId: defaultExternalDomainId,
          dnsName: '',
          authRequired: !!svc.requireAuth,
          deleted: false,
        });
        added += 1;
      });
      (meta.ports || []).forEach((p) => {
        const t = p.protocol === 'tcp' ? 'tcp' : p.protocol === 'udp' ? 'udp' : 'tcp';
        services.append({
          type: t as FormData['services'][number]['type'],
          internalPort: String(p.port),
          externalHostname: '',
          externalDomainId: '',
          dnsName: '',
          authRequired: false,
          deleted: false,
        });
        added += 1;
      });
      if (meta.entrypoint) {
        setValue('entrypoint', meta.entrypoint);
      }
      if (meta.env && typeof meta.env === 'object') {
        Object.entries(meta.env).forEach(([key, value]) => {
          envVars.append({ key, value });
        });
      }
      setMetadataMsg(`Loaded metadata: ${added} port(s) discovered.`);
    },
    onError: (err: ApiError) =>
      setMetadataMsg(`${err.message} — Use "Fetch metadata" to try again.`),
  });

  // Tracks the last image we auto-fetched so blurring the custom-image input
  // without changing it doesn't trigger a redundant fetch.
  const lastAutoFetchedImage = useRef<string | null>(null);
  const handleCustomImageBlur = () => {
    if (isEdit || template !== 'custom') return;
    const img = (customTemplate || '').trim();
    if (!img || img === lastAutoFetchedImage.current) return;
    lastAutoFetchedImage.current = img;
    metadataMutation.mutate(img);
  };

  const mutation = useMutation({
    mutationFn: (values: FormData) => {
      const servicesObj: Record<string, unknown> = {};
      values.services.forEach((s, idx) => {
        if (s.deleted && s.id) {
          servicesObj[`s${idx}`] = { id: s.id, deleted: true };
          return;
        }
        if (s.deleted) return;
        servicesObj[`s${idx}`] = {
          id: s.id,
          type: s.type,
          internalPort: s.internalPort ? parseInt(s.internalPort, 10) : undefined,
          externalHostname: s.externalHostname,
          externalDomainId: s.externalDomainId ? parseInt(s.externalDomainId, 10) : undefined,
          dnsName: s.dnsName,
          authRequired: s.authRequired,
          ...(isHttpService(s.type) && {
            authExceptions: s.authRequired
              ? (s.authExceptions ?? '').split('\n').map((line) => line.trim()).filter(Boolean)
              : [],
          }),
        };
      });
      const payload = {
        hostname: values.hostname,
        template: values.template === 'custom' ? values.customTemplate : values.template,
        customTemplate: values.customTemplate,
        entrypoint: values.entrypoint,
        nvidiaRequested: values.nvidiaRequested,
        services: servicesObj,
        environmentVars: values.environmentVars.filter((e) => e.key.trim()),
        // Volume attach/detach. New rows (no id) attach; existing rows flagged
        // `detach` detach; built-in and untouched existing rows are omitted.
        volumes: values.volumes.flatMap(
          (v): Array<Record<string, unknown>> => {
            if (v.id) {
              return v.detach && !v.builtin ? [{ id: v.id, detach: true }] : [];
            }
            return [{ name: v.name.trim(), mountPath: v.mountPath.trim(), mode: v.mode }];
          },
        ),
        restart: values.restart,
        // Only meaningful on create; the edit form manages sharing live.
        collaborators: values.collaborators,
      };
      type UpdateResult = {
        containerId: number;
        jobId: number | null;
        message: string;
        pendingRestart?: boolean;
        dnsWarnings: string[];
      };
      type SaveResult = UpdateResult | ContainerCreateResult;
      return (
        isEdit
          ? api.put<UpdateResult>(`/api/v1/sites/${siteId}/containers/${id}`, payload)
          : api.post<ContainerCreateResult>(`/api/v1/sites/${siteId}/containers`, payload)
      ) as Promise<SaveResult>;
    },
    onSuccess: (result) => {
      const dnsWarnings = (result as { dnsWarnings?: string[] }).dnsWarnings;
      // Prefer the server's message so update-status wording (restarting /
      // pending restart / updated) lives in one place.
      const message = (result as { message?: string }).message;
      toast.success(message || (isEdit ? 'Container updated' : 'Container queued for creation'));
      // exact:true so we only invalidate the list query and not its prefix
      // descendants (e.g. the still-mounted containerBootstrap query keyed
      // ['sites', siteId, 'containers', 'new']), which would otherwise refetch
      // GET /containers/new on this form right before we navigate away.
      qc.invalidateQueries({ queryKey: keys.containers(siteId!), exact: true });
      const jobId = (result as { jobId?: number | null }).jobId;
      if (jobId) {
        navigate(`/jobs/${jobId}`, { state: { dnsWarnings } });
      } else {
        navigate(`/sites/${siteId}/containers`, { state: { dnsWarnings } });
      }
    },
    onError: (err: ApiError, values) => {
      if (err.fields && Object.keys(err.fields).length > 0) {
        for (const idx of values.services.keys()) {
          const message = err.fields[`services.s${idx}.authExceptions`];
          if (message) {
            setError(`services.${idx}.authExceptions`, { type: 'server', message }, { shouldFocus: true });
            return;
          }
        }
        const detail = Object.entries(err.fields)
          .map(([f, m]) => `${f}: ${m}`)
          .join('; ');
        toast.error(`${err.message} — ${detail}`);
      } else {
        toast.error(err.message);
      }
    },
  });

  // Saving with restart enabled must be confirmed first — a restart is
  // disruptive and should never happen from a plain save (issue #449).
  const onSubmit = (values: FormData) => {
    if (isEdit && values.restart) {
      pendingValuesRef.current = values;
      setConfirmRestartOpen(true);
      return;
    }
    mutation.mutate(values);
  };

  if ((isEdit && containerLoading) || bootstrapLoading) {
    return (
      <div className="flex justify-center p-12">
        <Spinner size="lg" />
      </div>
    );
  }

  // No "— None —" option: an HTTP service must always have a domain selected
  // when any external domains exist. If none are defined, the list is empty.
  const domainOptions =
    bootstrap?.externalDomains.map((d) => ({ value: String(d.id), label: d.name })) || [];
  const templateOptions = [
    { value: '', label: 'Select a template' },
    ...COMMON_TEMPLATES.map((t) => ({ value: t.value, label: t.label })),
    { value: 'custom', label: 'Custom…' },
  ];

  return (
    <form onSubmit={handleSubmit(onSubmit)} noValidate>
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-6">
        <FormPageHeader
          icon={<Container className="size-6" />}
          title={isEdit ? `Edit container: ${container?.hostname ?? ''}` : 'New container'}
          subtitle={
            isEdit
              ? 'Update the container, its services, and environment variables.'
              : 'Configure a new container, expose services, and set environment variables.'
          }
          backTo={{ label: 'Back to containers', to: `/sites/${siteId}/containers` }}
        />

        {isReadOnly && (
          <Alert variant="info">
            <AlertDescription>
              This container is shared with you. Only the owner ({container?.owner}) can make
              changes.
            </AlertDescription>
          </Alert>
        )}

        <fieldset
          disabled={metadataMutation.isPending || isReadOnly}
          className={`flex flex-col gap-6 border-0 p-0 m-0 ${
            metadataMutation.isPending ? 'pointer-events-none opacity-60' : ''
          }`}
        >
        <Card padding="none" className={sectionCardClass}>
          <CardHeader className={sectionHeaderClass}>
            <CardTitle className="text-base">Basics</CardTitle>
          </CardHeader>
          <CardContent className={sectionContentClass}>
            <div className="flex items-end gap-2">
              <div className="flex-1">
                <Input
                  label="Hostname"
                  required
                  disabled={isEdit}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  error={formState.errors.hostname?.message}
                  hasError={!!formState.errors.hostname}
                  {...register('hostname')}
                />
              </div>
              {!isEdit && (
                <Tooltip content="Generate random hostname">
                  <Button
                    type="button"
                    variant="outline"
                    aria-label="Generate random hostname"
                    onClick={() => setValue('hostname', randomHostname())}
                  >
                    <Dices className="size-4" />
                  </Button>
                </Tooltip>
              )}
            </div>
            {!isEdit && (
              <>
                <div className="flex items-end gap-2">
                  <div className="flex-1">
                    <Select
                      label="Template"
                      value={template || ''}
                      disabled={metadataMutation.isPending}
                      onValueChange={(v) => {
                        setValue('template', v);
                        setMetadataMsg(null);
                        // Selecting a built-in template (anything other than the
                        // empty placeholder or "custom") auto-loads its metadata,
                        // reusing the same mutation as the Fetch metadata button.
                        if (v && v !== 'custom') {
                          metadataMutation.mutate(v);
                        }
                      }}
                      options={templateOptions}
                    />
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    leftIcon={<Search className="size-4" />}
                    isLoading={metadataMutation.isPending}
                    disabled={!(template === 'custom' ? customTemplate : template)}
                    onClick={() => {
                      const img = template === 'custom' ? customTemplate : template;
                      if (img) {
                        // Mark as fetched so the debounced custom-image effect
                        // doesn't immediately fire a duplicate request.
                        lastAutoFetchedImage.current = img.trim();
                        metadataMutation.mutate(img);
                      }
                    }}
                  >
                    Fetch metadata
                  </Button>
                </div>
                {template === 'custom' && (() => {
                  const customReg = register('customTemplate');
                  return (
                    <Input
                      label="Custom image"
                      helperText="Image reference, e.g. ghcr.io/org/image:tag"
                      placeholder="ghcr.io/org/image:tag"
                      disabled={metadataMutation.isPending}
                      {...customReg}
                      onBlur={(e) => {
                        customReg.onBlur(e);
                        handleCustomImageBlur();
                      }}
                    />
                  );
                })()}
                {metadataMsg && (
                  <p className="text-xs text-muted-foreground">{metadataMsg}</p>
                )}
                {(() => {
                  const definition = COMMON_TEMPLATES.find((t) => t.value === template)?.definition;
                  if (!definition) return null;
                  return (
                    <a
                      href={definition}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex w-fit items-center gap-1 text-xs text-(--color-primary,#1d4ed8) hover:underline"
                    >
                      <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
                      <span>View template definition</span>
                    </a>
                  );
                })()}
              </>
            )}
            <Input
              label="Entrypoint"
              placeholder="Override container entrypoint"
              {...register('entrypoint')}
            />
            <div
              className="flex w-fit items-center gap-3"
              onMouseEnter={() => !bootstrap?.nvidiaAvailable && setNvidiaTooltipOpen(true)}
              onMouseLeave={() => setNvidiaTooltipOpen(false)}
              onFocus={() => !bootstrap?.nvidiaAvailable && setNvidiaTooltipOpen(true)}
              onBlur={() => setNvidiaTooltipOpen(false)}
            >
              <Switch
                id="nvidia-requested"
                checked={!!bootstrap?.nvidiaAvailable && !!nvidiaRequested}
                disabled={!bootstrap?.nvidiaAvailable}
                onCheckedChange={(c) => setValue('nvidiaRequested', c)}
              />
              <Tooltip
                content="No NVIDIA nodes are available in this site"
                disabled={!!bootstrap?.nvidiaAvailable}
                open={nvidiaTooltipOpen}
                onOpenChange={setNvidiaTooltipOpen}
              >
                <label htmlFor="nvidia-requested" className="flex flex-col gap-0.5">
                  <span className="text-sm font-medium leading-none">Request NVIDIA GPU</span>
                  <span className="text-xs text-muted-foreground">
                    Schedule on a node with a GPU and pass it through
                  </span>
                </label>
              </Tooltip>
            </div>
            {isEdit && (
              <div className="flex flex-col gap-2">
                <Switch
                  label="Restart container after saving"
                  description="Turns on automatically when you change environment variables, the entrypoint, or volumes — those changes only take effect after a restart."
                  checked={!!restart}
                  onCheckedChange={(c) => {
                    restartTouchedRef.current = true;
                    setValue('restart', c);
                  }}
                />
                {requiresRestart && !restart && (
                  <Alert variant="warning">
                    <AlertDescription>
                      This change requires a restart, but none will be performed — it takes
                      effect the next time the container restarts.
                    </AlertDescription>
                  </Alert>
                )}
              </div>
            )}
          </CardContent>
        </Card>

        <Card padding="none" className={sectionCardClass}>
          <CardHeader className={sectionHeaderClass}>
            <CardTitle className="text-base">Services</CardTitle>
            <Button
              type="button"
              size="sm"
              variant="outline"
              leftIcon={<Plus className="size-4" />}
              onClick={() =>
                services.append({
                  type: 'http',
                  internalPort: '',
                  externalHostname: hostname || '',
                  externalDomainId: defaultExternalDomainId,
                  dnsName: '',
                  authRequired: false,
                  deleted: false,
                })
              }
            >
              Add service
            </Button>
          </CardHeader>
          <CardContent className={sectionContentClass}>
            {services.fields.length === 0 && (
              <p className="text-sm text-muted-foreground">No services defined.</p>
            )}
            {services.fields.map((f, idx) => {
              const svc = watch(`services.${idx}`);
              if (svc.deleted) return null;
              const isExisting = !!svc.id;
              return (
                <div key={f.id} className="grid gap-3 rounded-lg border border-border p-4">
                  {isExisting && (
                    <p className="text-xs text-muted-foreground">
                      {isHttpService(svc.type) && 'You can edit authentication settings here. '}
                      Delete and re-add this service to change its type, ports, or address.
                    </p>
                  )}
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_1fr_auto]">
                    <Select
                      label="Type"
                      value={svc.type}
                      onValueChange={(v) => {
                        const next = v as FormData['services'][number]['type'];
                        setValue(`services.${idx}.type`, next);
                        // When switching to an HTTP type, ensure a domain is
                        // selected (default to the site's first domain) so an
                        // HTTP service is never shown without one.
                        if (
                          isHttpService(next) &&
                          !svc.externalDomainId &&
                          defaultExternalDomainId
                        ) {
                          setValue(`services.${idx}.externalDomainId`, defaultExternalDomainId);
                        }
                      }}
                      options={SERVICE_TYPES}
                      disabled={isExisting}
                    />
                    <Input
                      label="Internal port"
                      type="number"
                      inputMode="numeric"
                      readOnly={isExisting}
                      {...register(`services.${idx}.internalPort`)}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      onClick={() => {
                        if (svc.id) setValue(`services.${idx}.deleted`, true);
                        else services.remove(idx);
                      }}
                      aria-label="Remove service"
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                  {isHttpService(svc.type) && (
                    <div className="grid gap-3 sm:grid-cols-2">
                      <Input
                        label="External hostname"
                        placeholder="app"
                        readOnly={isExisting}
                        {...register(`services.${idx}.externalHostname`)}
                      />
                      <Select
                        label="External domain"
                        value={svc.externalDomainId || ''}
                        onValueChange={(v) =>
                          setValue(`services.${idx}.externalDomainId`, v)
                        }
                        options={domainOptions}
                        disabled={isExisting}
                      />
                      <Switch
                        label="Require authentication"
                        checked={!!svc.authRequired}
                        onCheckedChange={(checked) => {
                          setValue(`services.${idx}.authRequired`, checked);
                          if (!checked) setValue(`services.${idx}.authExceptions`, '');
                        }}
                      />
                      {svc.authRequired && (
                        <div className="sm:col-span-2">
                          <Textarea
                            label="Authentication exceptions"
                            rows={3}
                            className="font-mono text-sm"
                            autoCapitalize="none"
                            autoCorrect="off"
                            spellCheck={false}
                            placeholder={'/health\n/api/webhooks/*'}
                            helperText="Enter one exact path per line, or append /* to match paths under a directory. Matching routes are public for all HTTP methods and receive no proxy identity headers. All requests count as activity, including health checks."
                            error={formState.errors.services?.[idx]?.authExceptions?.message}
                            {...register(`services.${idx}.authExceptions`)}
                          />
                        </div>
                      )}
                    </div>
                  )}
                  {(svc.type === 'tcp' || svc.type === 'udp') && (
                    <div>
                      <p className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                        External port
                      </p>
                      <p className="font-mono text-sm">
                        {svc.externalPort ?? (
                          <span className="text-muted-foreground">
                            Auto-assigned on save
                          </span>
                        )}
                      </p>
                    </div>
                  )}
                  {svc.type === 'srv' && (
                    <Input
                      label="DNS name"
                      placeholder="_service._tcp.example"
                      readOnly={isExisting}
                      {...register(`services.${idx}.dnsName`)}
                    />
                  )}
                </div>
              );
            })}
          </CardContent>
        </Card>

        <ResourcesSection
          siteId={siteId!}
          hostname={debouncedHostname}
          owner={isEdit ? container?.owner : undefined}
          isNewContainer={!isEdit}
          sectionCardClass={sectionCardClass}
          sectionHeaderClass={sectionHeaderClass}
          sectionContentClass={sectionContentClass}
        />

        <Card padding="none" className={sectionCardClass}>
          <CardHeader className={sectionHeaderClass}>
            <CardTitle className="text-base">Environment variables</CardTitle>
            <Button
              type="button"
              size="sm"
              variant="outline"
              leftIcon={<Plus className="size-4" />}
              onClick={() => envVars.append({ key: '', value: '' })}
            >
              Add variable
            </Button>
          </CardHeader>
          <CardContent className={sectionContentClass}>
            {envVars.fields.length === 0 && (
              <p className="text-sm text-muted-foreground">No environment variables.</p>
            )}
            {envVars.fields.map((f, idx) => (
              <div key={f.id} className="grid grid-cols-[1fr_1fr_auto] gap-2">
                <Input
                  label={idx === 0 ? 'Key' : undefined}
                  hideLabel={idx !== 0}
                  placeholder="KEY"
                  autoCapitalize="characters"
                  autoCorrect="off"
                  spellCheck={false}
                  {...register(`environmentVars.${idx}.key`)}
                />
                <Input
                  label={idx === 0 ? 'Value' : undefined}
                  hideLabel={idx !== 0}
                  placeholder="value"
                  autoCorrect="off"
                  spellCheck={false}
                  {...register(`environmentVars.${idx}.value`)}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="self-end"
                  onClick={() => envVars.remove(idx)}
                  aria-label="Remove"
                >
                  <Trash2 className="size-4" />
                </Button>
              </div>
            ))}
          </CardContent>
        </Card>
        <Card padding="none" className={sectionCardClass}>
          <CardHeader className={sectionHeaderClass}>
            <CardTitle className="text-base">Volumes</CardTitle>
            <Button
              type="button"
              size="sm"
              variant="outline"
              leftIcon={<Plus className="size-4" />}
              onClick={() => volumes.append({ name: '', mountPath: '', mode: 'rw', detach: false })}
            >
              Add volume
            </Button>
          </CardHeader>
          <CardContent className={sectionContentClass}>
            <p className="text-sm text-muted-foreground">
              Persistent bind-mount directories. Data survives delete + recreate on the same
              hostname. Volume storage is not backed up by the platform.
            </p>
            {volumes.fields.length === 0 && (
              <p className="text-sm text-muted-foreground">No volumes.</p>
            )}
            {volumes.fields.map((f, idx) => {
              // NOTE: `f.id` is react-hook-form's internal field key (always
              // present), NOT the server volume id. Read the watched row so
              // `existing`/`builtin` reflect the actual data — otherwise every
              // freshly appended row would look "existing" and be read-only.
              const row = watch(`volumes.${idx}`);
              const existing = row?.id !== undefined && row?.id !== null;
              const builtin = !!row?.builtin;
              const detaching = row?.detach;
              return (
                <div
                  key={f.id}
                  className="grid grid-cols-[1fr_1.5fr_auto_auto] items-end gap-2"
                >
                  {existing ? (
                    <>
                      <Input
                        label={idx === 0 ? 'Name' : undefined}
                        hideLabel={idx !== 0}
                        value={row?.name ?? ''}
                        readOnly
                        disabled
                      />
                      <Input
                        label={idx === 0 ? 'Mount path' : undefined}
                        hideLabel={idx !== 0}
                        value={row?.mountPath ?? ''}
                        readOnly
                        disabled
                      />
                      <div className="text-xs text-muted-foreground self-center">
                        {(row?.mode ?? '').toUpperCase()}
                        {row?.status ? ` · ${row.status}` : ''}
                        {builtin ? ' · built-in' : ''}
                      </div>
                      {builtin ? (
                        <span className="text-xs text-muted-foreground self-center">—</span>
                      ) : (
                        <Button
                          type="button"
                          variant={detaching ? 'danger' : 'ghost'}
                          size="icon"
                          className="self-end"
                          onClick={() => setValue(`volumes.${idx}.detach`, !detaching)}
                          aria-label={detaching ? 'Cancel detach' : 'Detach volume'}
                        >
                          <Trash2 className="size-4" />
                        </Button>
                      )}
                    </>
                  ) : (
                    <>
                      <Input
                        label={idx === 0 ? 'Name' : undefined}
                        hideLabel={idx !== 0}
                        placeholder="data"
                        autoCorrect="off"
                        spellCheck={false}
                        error={formState.errors.volumes?.[idx]?.name?.message}
                        {...register(`volumes.${idx}.name`)}
                      />
                      <Input
                        label={idx === 0 ? 'Mount path' : undefined}
                        hideLabel={idx !== 0}
                        placeholder="/mnt/data"
                        autoCorrect="off"
                        spellCheck={false}
                        error={formState.errors.volumes?.[idx]?.mountPath?.message}
                        {...register(`volumes.${idx}.mountPath`)}
                      />
                      <select
                        className="h-9 rounded-md border border-input bg-transparent px-2 text-sm self-end"
                        aria-label="Mode"
                        {...register(`volumes.${idx}.mode`)}
                      >
                        <option value="rw">Read-write</option>
                        <option value="ro">Read-only</option>
                      </select>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="self-end"
                        onClick={() => volumes.remove(idx)}
                        aria-label="Remove"
                      >
                        <Trash2 className="size-4" />
                      </Button>
                    </>
                  )}
                </div>
              );
            })}
          </CardContent>
        </Card>
        {isEdit && container && session?.isAdmin && (
          <Card padding="none" className={sectionCardClass}>
            <CardHeader className={sectionHeaderClass}>
              <CardTitle className="text-base">Ownership</CardTitle>
            </CardHeader>
            <CardContent className={sectionContentClass}>
              <TransferOwnership
                siteId={siteId!}
                containerId={container.id}
                hostname={container.hostname}
                owner={container.owner}
              />
            </CardContent>
          </Card>
        )}
        <Card padding="none" className={sectionCardClass}>
          <CardHeader className={sectionHeaderClass}>
            <CardTitle className="text-base">Sharing</CardTitle>
          </CardHeader>
          <CardContent className={sectionContentClass}>
            {isEdit && container ? (
              <>
                <p className="text-sm text-muted-foreground">
                  Share this container with other users for collaboration. They will see it in
                  their All containers tab.
                </p>
                <CollaboratorsManager
                  siteId={siteId!}
                  containerId={container.id}
                  collaborators={container.collaborators}
                />
              </>
            ) : (
              <>
                <p className="text-sm text-muted-foreground">
                  Optionally add other users as collaborators. They will see this container in
                  their All containers tab once it is created.
                </p>
                <CollaboratorChips
                  usernames={collaborators}
                  emptyText="No collaborators."
                  onRemove={(u) =>
                    setValue(
                      'collaborators',
                      collaborators.filter((x) => x !== u),
                    )
                  }
                />
                <AddCollaboratorField
                  label="Collaborator"
                  onAdd={(u) => {
                    if (!collaborators.includes(u)) {
                      setValue('collaborators', [...collaborators, u]);
                    }
                  }}
                />
              </>
            )}
          </CardContent>
          {!isReadOnly && (
            <CardFooter className="flex flex-wrap justify-end gap-2 border-t border-border bg-muted/30 px-6 py-3">
              <Button
                type="button"
                variant="ghost"
                onClick={() => navigate(`/sites/${siteId}/containers`)}
              >
                Cancel
              </Button>
              <Button type="submit" variant="primary" isLoading={mutation.isPending}>
                {isEdit ? 'Save changes' : 'Create container'}
              </Button>
            </CardFooter>
          )}
        </Card>
        </fieldset>

        {mutation.error && (
          <Alert variant="danger">
            <AlertDescription>{(mutation.error as ApiError).message}</AlertDescription>
          </Alert>
        )}
      </div>

      <Modal open={confirmRestartOpen} onOpenChange={setConfirmRestartOpen}>
        <ModalHeader>
          <ModalTitle>Restart container?</ModalTitle>
          <ModalClose />
        </ModalHeader>
        <ModalBody>
          <p className="text-sm">
            Saving will stop and start <strong>{container?.hostname}</strong>, interrupting
            anything currently running in it.
          </p>
        </ModalBody>
        <ModalFooter>
          <Button
            type="button"
            variant="ghost"
            className="cursor-pointer"
            onClick={() => setConfirmRestartOpen(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="primary"
            className="cursor-pointer"
            isLoading={mutation.isPending}
            onClick={() => {
              if (pendingValuesRef.current) mutation.mutate(pendingValuesRef.current);
              setConfirmRestartOpen(false);
            }}
          >
            Save &amp; restart
          </Button>
        </ModalFooter>
      </Modal>
    </form>
  );
}
