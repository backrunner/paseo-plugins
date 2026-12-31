import type { SubscriptionEvent, SubscriptionInput } from '@getpaseo/plugin';
import { useSubscription } from '@getpaseo/plugin/client';
import { useEffect, useRef, useState } from 'react';
import { messageSearch } from '../shared/contracts';

type Contract = NonNullable<typeof messageSearch>;
type Input = SubscriptionInput<Contract>;
type Progress = SubscriptionEvent<Contract>;
type State = Progress & { key: string; deep: boolean; stopped?: boolean; error?: boolean };

export const canStreamMessages = Boolean(messageSearch && typeof useSubscription === 'function');

// Mount only for a settled, non-empty query. Changing filters or leaving the
// picker releases the subscription and stops further timeline reads.
function MessageStream({
  input,
  onEvent,
  onError,
}: {
  input: Input;
  onEvent(event: Progress): void;
  onError(): void;
}) {
  // Late batches from a released project or query must never replace the new results.
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const subscription = useSubscription(messageSearch!, input, (event) => {
    if (active.current) onEvent(event);
  });
  useEffect(() => {
    if (subscription.status === 'error') onError();
  }, [subscription.status, onError]);
  return null;
}

export function useMessageSearch(hostId: string, input: Omit<Input, 'deep'>, updating: boolean) {
  const key = JSON.stringify([hostId, input]);
  const [progress, setProgress] = useState<State>();
  const enabled = canStreamMessages && !!input.query;
  const current = progress?.key === key ? progress : undefined;
  const start = (deep: boolean) =>
    setProgress({
      key,
      deep,
      items: current?.items ?? [],
      failed: 0,
      scanned: 0,
      total: 0,
      more: false,
      done: false,
    });
  useEffect(() => {
    setProgress(undefined);
  }, [key]);

  const running = enabled && !current?.done && !updating;
  const deep = current?.deep ?? false;
  const stream = running ? (
    <MessageStream
      key={key + deep}
      input={{ ...input, deep }}
      onEvent={(event) =>
        setProgress((previous) => {
          const items = previous?.key === key ? previous.items : [];
          return {
            ...event,
            key,
            deep,
            items: event.items.length ? [...items, ...event.items] : items,
          };
        })
      }
      onError={() =>
        setProgress((previous) => ({
          key,
          deep,
          items: previous?.key === key ? previous.items : [],
          failed: 0,
          scanned: 0,
          total: 0,
          more: true,
          done: true,
          error: true,
        }))
      }
    />
  ) : null;
  return {
    stream,
    current,
    running,
    enabled,
    searchAll: () => start(true),
    retry: () => start(deep),
    stop: () =>
      setProgress({
        key,
        deep,
        items: current?.items ?? [],
        failed: 0,
        scanned: current?.scanned ?? 0,
        total: current?.total ?? 0,
        more: true,
        done: true,
        stopped: true,
      }),
  };
}
