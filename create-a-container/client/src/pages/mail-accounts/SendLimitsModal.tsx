import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Alert, AlertDescription, Button, Input, Modal, ModalBody, ModalClose, ModalFooter,
  ModalHeader, ModalTitle, Textarea, useToast,
} from '@mieweb/ui';
import { api, ApiError } from '@/lib/api';
import { useSession } from '@/lib/auth';
import { keys } from '@/lib/queries';
import { formatSendLimit } from '@/lib/resources';
import type { MailAccount, ResourceRequest } from '@/lib/types';

const toInput = (value: number | null) => (value === null ? '' : String(value));
const toLimit = (input: string) => (input.trim() === '' ? null : Number(input));
const isValidLimit = (input: string, allowBlank: boolean) =>
  input.trim() === '' ? allowBlank : Number.isInteger(Number(input)) && Number(input) >= 1;

/**
 * Outbound limits (recipients per rolling hour / 24 hours). Admins set them
 * directly — blank is unlimited. Owners file a request that an admin reviews
 * on the Resource Requests page; lowering a limit applies immediately.
 */
export function SendLimitsModal({
  account,
  onClose,
}: {
  account: MailAccount;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const { data: session } = useSession();
  const isAdmin = !!session?.isAdmin;
  const [hourly, setHourly] = useState(toInput(account.sendLimitHourly));
  const [daily, setDaily] = useState(toInput(account.sendLimitDaily));
  const [comment, setComment] = useState('');

  const changed = {
    hourly: toLimit(hourly) !== account.sendLimitHourly,
    daily: toLimit(daily) !== account.sendLimitDaily,
  };
  const valid = isValidLimit(hourly, isAdmin) && isValidLimit(daily, isAdmin);
  const canSubmit = valid && (changed.hourly || changed.daily);

  const onSaved = () => {
    qc.invalidateQueries({ queryKey: keys.mailAccounts() });
    qc.invalidateQueries({ queryKey: ['resource-requests'] });
    onClose();
  };

  const save = useMutation({
    mutationFn: async () => {
      if (isAdmin) {
        await api.patch<MailAccount>(`/api/v1/mail-accounts/${account.id}`, {
          sendLimitHourly: toLimit(hourly),
          sendLimitDaily: toLimit(daily),
        });
        return null;
      }
      return api.post<ResourceRequest[]>(`/api/v1/mail-accounts/${account.id}/requests`, {
        ...(changed.hourly ? { sendLimitHourly: toLimit(hourly) } : {}),
        ...(changed.daily ? { sendLimitDaily: toLimit(daily) } : {}),
        comment: comment.trim() || undefined,
      });
    },
    onSuccess: (requests) => {
      if (requests?.some((r) => r.status === 'pending')) {
        toast.success('Request submitted for admin approval — track it under My Requests');
      } else {
        toast.success('Send limits updated');
      }
      onSaved();
    },
  });

  const fieldHelp = isAdmin ? 'Leave empty for unlimited.' : undefined;

  return (
    <Modal open onOpenChange={(open) => !open && onClose()} size="lg">
      <ModalHeader>
        <ModalTitle>Send limits — {account.address}</ModalTitle>
        <ModalClose />
      </ModalHeader>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (canSubmit) save.mutate();
        }}
      >
        <ModalBody className="flex flex-col gap-4">
          <p className="text-sm text-[var(--mieweb-muted-foreground,#737373)]">
            Every recipient of a message counts toward the limits, over a rolling hour and a
            rolling 24 hours. Mail over a limit is deferred (SMTP 451 4.7.1) until the window
            frees up. Current limits: {formatSendLimit(account.sendLimitHourly, 'hour')},{' '}
            {formatSendLimit(account.sendLimitDaily, 'day')}.
          </p>
          {!isAdmin && (
            <Alert variant="info">
              <AlertDescription>
                Raising a limit sends a request to the administrators. Lowering one applies
                right away.
              </AlertDescription>
            </Alert>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <Input
              type="number"
              min={1}
              step={1}
              inputMode="numeric"
              label="Recipients per hour"
              value={hourly}
              onChange={(e) => setHourly(e.target.value)}
              placeholder={isAdmin ? 'Unlimited' : undefined}
              helperText={fieldHelp}
              required={!isAdmin}
            />
            <Input
              type="number"
              min={1}
              step={1}
              inputMode="numeric"
              label="Recipients per day"
              value={daily}
              onChange={(e) => setDaily(e.target.value)}
              placeholder={isAdmin ? 'Unlimited' : undefined}
              helperText={fieldHelp}
              required={!isAdmin}
            />
          </div>
          {!isAdmin && (
            <Textarea
              label="Reason"
              placeholder="What will this address send, and to whom?"
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              maxLength={1000}
            />
          )}
          {save.error && (
            <Alert variant="danger" role="alert">
              <AlertDescription>{(save.error as ApiError).message}</AlertDescription>
            </Alert>
          )}
        </ModalBody>
        <ModalFooter>
          <Button type="button" variant="ghost" className="cursor-pointer" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            className="cursor-pointer"
            isLoading={save.isPending}
            disabled={!canSubmit}
          >
            {isAdmin ? 'Save' : 'Submit request'}
          </Button>
        </ModalFooter>
      </form>
    </Modal>
  );
}
