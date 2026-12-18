import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Alert, AlertDescription, Badge, Button, PageHeader, Spinner, Switch,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow, useToast,
} from '@mieweb/ui';
import { Forward, Gauge, Mail, MailX, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { api, ApiError } from '@/lib/api';
import { useSession } from '@/lib/auth';
import { keys, queries } from '@/lib/queries';
import { formatSendLimit } from '@/lib/resources';
import type { MailAccount, MailAccountSecret, ResourceRequest } from '@/lib/types';
import { useDocumentTitle } from '@/lib/useDocumentTitle';
import { ForwardingModal } from './ForwardingModal';
import { MailCredentialsAlert } from './MailCredentialsAlert';
import { NewMailAccountForm } from './NewMailAccountForm';
import { SendLimitsModal } from './SendLimitsModal';
import { SuppressionsModal } from './SuppressionsModal';
import { UnsubscribeHeadersRequestModal } from './UnsubscribeHeadersRequestModal';

/** Pending request types per account, to flag changes awaiting approval. */
function pendingTypesByAccount(requests: ResourceRequest[] | undefined) {
  const byAccount = new Map<string, Set<string>>();
  for (const r of requests ?? []) {
    if (!r.mailAccountId) continue;
    const types = byAccount.get(r.mailAccountId) ?? new Set<string>();
    types.add(r.resourceType);
    byAccount.set(r.mailAccountId, types);
  }
  return byAccount;
}

export function MailAccountsListPage() {
  useDocumentTitle('Email accounts');
  const { data: session } = useSession();
  const isAdmin = !!session?.isAdmin;
  const [showAll, setShowAll] = useState(false);
  const listAll = isAdmin && showAll;
  const { data, isLoading, error } = useQuery({
    queryKey: keys.mailAccountList(listAll),
    queryFn: () => queries.listMailAccounts(listAll),
  });
  const { data: pendingRequests } = useQuery({
    queryKey: keys.resourceRequests('pending'),
    queryFn: () => queries.listResourceRequests('pending'),
  });
  const pending = pendingTypesByAccount(pendingRequests);
  const qc = useQueryClient();
  const toast = useToast();
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<MailAccountSecret | null>(null);
  const [suppressionsFor, setSuppressionsFor] = useState<MailAccount | null>(null);
  const [forwardingFor, setForwardingFor] = useState<MailAccount | null>(null);
  const [limitsFor, setLimitsFor] = useState<MailAccount | null>(null);
  const [headersOffFor, setHeadersOffFor] = useState<MailAccount | null>(null);

  const invalidate = () => qc.invalidateQueries({ queryKey: keys.mailAccounts() });

  const patch = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) =>
      api.patch<MailAccount>(`/api/v1/mail-accounts/${id}`, body),
    onSuccess: invalidate,
    onError: (err: ApiError) => toast.error(err.message),
  });

  const rotate = useMutation({
    mutationFn: (id: string) =>
      api.post<MailAccountSecret>(`/api/v1/mail-accounts/${id}/rotate-password`),
    onSuccess: (secret) => {
      setCreated(secret);
      invalidate();
    },
    onError: (err: ApiError) => toast.error(err.message),
  });

  const del = useMutation({
    mutationFn: (id: string) => api.delete(`/api/v1/mail-accounts/${id}`),
    onSuccess: () => {
      toast.success('Email account deleted');
      invalidate();
    },
    onError: (err: ApiError) => toast.error(err.message),
  });

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Email accounts"
        subtitle="SMTP submission and IMAP mailboxes on your external domains"
        icon={<Mail className="size-6" />}
        actions={
          <div className="flex flex-wrap items-center gap-4">
            {isAdmin && (
              <Switch
                label="All users' accounts"
                checked={showAll}
                onCheckedChange={setShowAll}
              />
            )}
            {!creating && (
              <Button
                variant="primary"
                className="cursor-pointer"
                leftIcon={<Plus className="size-4" />}
                onClick={() => setCreating(true)}
              >
                New email account
              </Button>
            )}
          </div>
        }
      />

      {created && <MailCredentialsAlert created={created} onDismiss={() => setCreated(null)} />}

      {creating && (
        <NewMailAccountForm
          onCreated={(secret) => {
            setCreated(secret);
            setCreating(false);
          }}
          onCancel={() => setCreating(false)}
        />
      )}

      {error && (
        <Alert variant="danger">
          <AlertDescription>{(error as ApiError).message}</AlertDescription>
        </Alert>
      )}
      {isLoading && (
        <div className="flex justify-center p-12">
          <Spinner size="lg" />
        </div>
      )}

      {data && data.length === 0 && !creating && (
        <Alert variant="info">
          <AlertDescription>
            No email accounts yet. Create one to send via SMTP (ports 587/465) and read replies
            via IMAP (ports 993/143) on an enabled domain.
          </AlertDescription>
        </Alert>
      )}

      {data && data.length > 0 && (
        <Table responsive>
          <TableHeader>
            <TableRow>
              <TableHead>Address</TableHead>
              {listAll && <TableHead>Owner</TableHead>}
              <TableHead>Description</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Quota</TableHead>
              <TableHead>Send limit</TableHead>
              <TableHead>Unsubscribe headers</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.map((a: MailAccount) => (
              <TableRow key={a.id}>
                <TableCell className="font-mono text-sm">{a.address}</TableCell>
                {listAll && <TableCell>{a.owner ?? '—'}</TableCell>}
                <TableCell>{a.description || '—'}</TableCell>
                <TableCell>
                  <div className="flex flex-wrap gap-1">
                    {a.enabled ? (
                      <Badge variant="success">Enabled</Badge>
                    ) : (
                      <Badge variant="secondary">Disabled</Badge>
                    )}
                    {a.domain && !a.domain.canSend && (
                      <Badge variant="warning" title="The domain is disabled or its DNS no longer verifies — SMTP login is refused; IMAP stays readable.">
                        Domain can't send
                      </Badge>
                    )}
                    {a.forwards.length > 0 && (
                      <Badge variant="secondary" title={`Forwards to ${a.forwards.join(', ')}`}>
                        {a.forwardKeepCopy ? 'Forwarding' : 'Forward only'}
                      </Badge>
                    )}
                  </div>
                </TableCell>
                <TableCell>{a.quotaMb} MB</TableCell>
                <TableCell className="whitespace-nowrap text-sm">
                  {formatSendLimit(a.sendLimitHourly, 'hour')}
                  <br />
                  {formatSendLimit(a.sendLimitDaily, 'day')}
                  {(pending.get(a.id)?.has('mail_hourly') || pending.get(a.id)?.has('mail_daily')) && (
                    <div>
                      <Badge variant="warning">Change pending</Badge>
                    </div>
                  )}
                </TableCell>
                <TableCell>
                  <div className="flex flex-col items-start gap-1">
                    <Switch
                      checked={a.unsubscribeHeaders}
                      onCheckedChange={(checked: boolean) => {
                        // Owners turn headers off only through an admin-approved request.
                        if (!checked && !isAdmin) setHeadersOffFor(a);
                        else patch.mutate({ id: a.id, body: { unsubscribeHeaders: checked } });
                      }}
                      disabled={!isAdmin && a.unsubscribeHeaders && pending.get(a.id)?.has('mail_unsubscribe')}
                      aria-label={`Toggle RFC 8058 unsubscribe headers for ${a.address}`}
                    />
                    {pending.get(a.id)?.has('mail_unsubscribe') && (
                      <Badge variant="warning">Off requested</Badge>
                    )}
                  </div>
                </TableCell>
                <TableCell className="text-right">
                  <div className="flex flex-wrap justify-end gap-2">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="cursor-pointer"
                      leftIcon={<RefreshCw className="size-4" />}
                      onClick={() => {
                        if (confirm(`Rotate the password for ${a.address}? The current password stops working immediately.`)) {
                          rotate.mutate(a.id);
                        }
                      }}
                      disabled={rotate.isPending}
                    >
                      Rotate password
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="cursor-pointer"
                      leftIcon={<Forward className="size-4" />}
                      onClick={() => setForwardingFor(a)}
                    >
                      Forwarding
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="cursor-pointer"
                      leftIcon={<MailX className="size-4" />}
                      onClick={() => setSuppressionsFor(a)}
                    >
                      Suppressions
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="cursor-pointer"
                      leftIcon={<Gauge className="size-4" />}
                      onClick={() => setLimitsFor(a)}
                      aria-label={`Send limits for ${a.address}`}
                    >
                      Send limits
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="cursor-pointer"
                      onClick={() => patch.mutate({ id: a.id, body: { enabled: !a.enabled } })}
                      disabled={patch.isPending}
                    >
                      {a.enabled ? 'Disable' : 'Enable'}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="cursor-pointer"
                      leftIcon={<Trash2 className="size-4" />}
                      onClick={() => {
                        if (confirm(`Delete ${a.address}? Its mailbox is removed after a retention window.`)) {
                          del.mutate(a.id);
                        }
                      }}
                      disabled={del.isPending}
                    >
                      Delete
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}

      {suppressionsFor && (
        <SuppressionsModal account={suppressionsFor} onClose={() => setSuppressionsFor(null)} />
      )}
      {forwardingFor && (
        <ForwardingModal account={forwardingFor} onClose={() => setForwardingFor(null)} />
      )}
      {limitsFor && (
        <SendLimitsModal account={limitsFor} onClose={() => setLimitsFor(null)} />
      )}
      {headersOffFor && (
        <UnsubscribeHeadersRequestModal account={headersOffFor} onClose={() => setHeadersOffFor(null)} />
      )}
    </div>
  );
}
