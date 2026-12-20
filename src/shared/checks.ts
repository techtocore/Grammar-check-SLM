import { createLogger } from './logger';
import {
  newRequestId,
  sendToBackground,
  type BackgroundMessage,
  type CheckResult,
} from './messages';

const log = createLogger('checks');
type Check = Extract<BackgroundMessage, { type: 'check' | 'correct' }>;

/** AbortSignals cannot cross Chrome's message boundary. Cancel only the outstanding pass. */
export async function sendCheck(
  request: Omit<Check, 'target' | 'requestId'>,
  signal: AbortSignal,
): Promise<CheckResult> {
  signal.throwIfAborted();
  const requestId = newRequestId();
  const cancel = async (): Promise<void> => {
    try {
      await sendToBackground({ type: 'check:cancel', target: 'background', requestId });
    } catch (error) {
      log.warn('Could not cancel a superseded check.', error);
    }
  };
  const onAbort = (): void => void cancel();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await sendToBackground<CheckResult>({ ...request, target: 'background', requestId });
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** Track work before it starts waiting for settings, a model load, or the inference queue. */
export class PendingChecks {
  private readonly active = new Map<string, AbortController>();

  async run<T>(id: string, check: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.active.has(id)) throw new Error('A check with this ID is already in progress.');
    const controller = new AbortController();
    this.active.set(id, controller);
    try {
      const result = await check(controller.signal);
      controller.signal.throwIfAborted();
      return result;
    } finally {
      this.active.delete(id);
    }
  }

  cancel(id: string): boolean {
    const controller = this.active.get(id);
    if (!controller || controller.signal.aborted) return false;
    controller.abort();
    return true;
  }
}
