// The AI queue is strictly first in, first out, runs one item at a time and only for the selected agent.
import { pass, fail } from './helpers.mjs';
import { createHermeticDb } from './support/hermetic-db.ts';
import { DbDriver } from './../src/db/driver.ts';
import { AiQueue, TUNNEL_AGENT } from './../src/ai-queue/queue.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const item = (ref: string, kind: string, extra: Record<string, unknown> = {}) => ({ ref, kind, title: ref, input: ref, prompt: `local ${ref}`, remotePrompt: `remote ${ref}`, ...extra });
const hermetic = createHermeticDb({ prefix: 'scope-ai-queue-' });
try {
  const queue = new AiQueue(new DbDriver(hermetic.path));
  check(await queue.agent() === TUNNEL_AGENT, 'the ChatGPT tunnel is the agent until another one is picked');
  await queue.enqueue(item('cli-only', 'fix-portal', { remotePrompt: null })).then(
    () => fail('a task ChatGPT cannot do was queued for the tunnel'),
    () => pass('a task ChatGPT cannot do is refused while the tunnel is selected'),
  );

  await queue.setAgent('claude');
  await queue.enqueue(item('a', 'fix-portal', { remotePrompt: null }));
  await queue.enqueue(item('b', 'discover'));
  await queue.enqueue(item('c', 'evaluate'));
  check(await queue.claim('codex') === null, 'an agent that is not selected gets nothing');
  check(await queue.claim('claude', { ref: 'c' }) === null, 'nothing is taken out of order');

  await queue.setAgent(TUNNEL_AGENT);
  const first = await queue.claim(TUNNEL_AGENT);
  check(first?.ref === 'b' && first.prompt === 'remote b', 'ChatGPT gets the oldest item it can do, with the self-contained instructions');
  const state = await queue.list();
  check(state.items.find((i) => i.ref === 'a')?.status === 'failed' && state.waiting === 1, 'an older item ChatGPT cannot do fails with the reason instead of blocking');
  check((await queue.claim(TUNNEL_AGENT))?.ref === 'b', 'asking again returns the item already in progress');
  await queue.answer(first!.id, 'found two');
  check((await queue.get(first!.id))?.status === 'done', 'a returned answer finishes a task with nothing to apply');

  const second = await queue.claim(TUNNEL_AGENT);
  await queue.answer(second!.id, 'VERDICT: 4/5 — good');
  check((await queue.get(second!.id))?.status === 'answered', 'an evaluation waits for SCOPE to save the report');
  await queue.finish(second!.id, { answer: 'saved as 007' });
  check((await queue.get(second!.id))?.answer === 'saved as 007', 'what SCOPE saved replaces the raw answer');
  check((await queue.get(second!.id))?.status === 'done', 'then it is done');

  await queue.setAgent('claude');
  await queue.enqueue(item('d', 'research'));
  await queue.enqueue(item('e', 'research'));
  const running = await queue.claim('claude', { kinds: ['research'] });
  check(running?.ref === 'd' && running.prompt === 'local d', 'a CLI on this machine gets its own instructions');
  check(await queue.claim('claude') === null, 'one item runs at a time');
  check(await queue.progress(running!.id, [{ kind: 'tool', label: 'Read', ts: 1 }]), 'progress is recorded while it runs');
  await queue.progress(running!.id, [], 'half an answer');
  check((await queue.get(running!.id))?.answer === 'half an answer', 'a partial answer can be shown while it runs');
  await queue.failInterrupted();
  check((await queue.get(running!.id))?.status === 'failed', 'a run cut by a restart is failed, not repeated');
  await queue.remove((await queue.claim('claude'))!.id);
  check(!(await queue.progress(running!.id + 1, [])), 'a removed item tells the runner to stop');
  await queue.clearFinished();
  check((await queue.list()).items.length === 0, 'finished items can be cleared');
} finally {
  await hermetic.dispose();
}
