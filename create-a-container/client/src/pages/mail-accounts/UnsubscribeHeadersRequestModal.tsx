import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Alert, AlertDescription, Button, Modal, ModalBody, ModalClose, ModalFooter,
  ModalHeader, ModalTitle, Textarea, useToast,
} from '@mieweb/ui';
import { api, ApiError } from '@/lib/api';
import type { MailAccount, ResourceRequest } from '@/lib/types';

/**
 * Owners cannot turn off RFC 8058 unsubscribe headers themselves — mail
 * without them is harder for recipients to opt out of — so this files a
 * request an admin reviews on the Resource Requests page.
 */
export function UnsubscribeHeadersRequestModal({
  account,
  onClose,
}: {
  account: MailAccount;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [comment, setComment] = useState('');

  const submit = useMutation({
    mutationFn: () =>
      api.post<ResourceRequest[]>(`/api/v1/mail-accounts/${account.id}/requests`, {
        unsubscribeHeaders: false,
        comment: comment.trim() || undefined,
      }),
    onSuccess: () => {
      toast.success('Request submitted for admin approval — track it under My Requests');
      qc.invalidateQueries({ queryKey: ['resource-requests'] });
      onClose();
    },
  });

  return (
    <Modal open onOpenChange={(open) => !open && onClose()} size="lg">
      <ModalHeader>
        <ModalTitle>Turn off unsubscribe headers — {account.address}</ModalTitle>
        <ModalClose />
      </ModalHeader>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit.mutate();
        }}
      >
        <ModalBody className="flex flex-col gap-4">
          <p className="text-sm text-[var(--mieweb-muted-foreground,#737373)]">
            Unsubscribe headers give recipients a one-click way to stop mail from this address,
            and mailbox providers expect them on bulk mail. Turning them off is meant for purely
            transactional mail (receipts, password resets) and needs administrator approval.
            They stay on until the request is approved.
          </p>
          <Textarea
            label="Reason"
            placeholder="What does this address send, and why should it skip unsubscribe headers?"
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            maxLength={1000}
          />
          {submit.error && (
            <Alert variant="danger" role="alert">
              <AlertDescription>{(submit.error as ApiError).message}</AlertDescription>
            </Alert>
          )}
        </ModalBody>
        <ModalFooter>
          <Button type="button" variant="ghost" className="cursor-pointer" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" className="cursor-pointer" isLoading={submit.isPending}>
            Submit request
          </Button>
        </ModalFooter>
      </form>
    </Modal>
  );
}
