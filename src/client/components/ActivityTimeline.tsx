// An assistant turn's working — thinking and status-chip tools — as one vertical timeline per
// contiguous run, in place of a <details> per thought and a loose chip per call. Prose and graded
// blocks are not steps: they break the run and render exactly as before.
import { useEffect, useId, useState, type ReactNode } from 'react';
import { MessagePrimitive, useAuiState, useMessage, type EnrichedPartState } from '@assistant-ui/react';
import { TerminalWindowIcon as TerminalWindow } from '@phosphor-icons/react/dist/csr/TerminalWindow';
import { BrainIcon as Brain } from '@phosphor-icons/react/dist/csr/Brain';
import { BooksIcon as Books } from '@phosphor-icons/react/dist/csr/Books';
import { CaretRightIcon as CaretRight } from '@phosphor-icons/react/dist/csr/CaretRight';
import { FileTextIcon as FileText } from '@phosphor-icons/react/dist/csr/FileText';
import { GlobeIcon as Globe } from '@phosphor-icons/react/dist/csr/Globe';
import { NotebookIcon as Notebook } from '@phosphor-icons/react/dist/csr/Notebook';
import { WarningCircleIcon as WarningCircle } from '@phosphor-icons/react/dist/csr/WarningCircle';
import { WrenchIcon as Wrench } from '@phosphor-icons/react/dist/csr/Wrench';
import { scrubModelArtifacts } from '../lib/panelBus.js';
import {
  buildSteps, codeOf, isThoughtPart, isWorkingPart, stepFacts, summarizeSteps, toolFailure, workingGroupBy,
  type Step, type StepFacts, type StepKind, type WorkingPartLike,
} from '../lib/workingSteps.js';
import { AsidePart } from './AsidePart.js';
import { MarkdownText } from './MarkdownText.js';
import { ToolStatusChip, toolLabel } from './ToolStatusChip.js';

const ICONS: Record<StepKind, typeof Brain> = {
  thought: Brain, notes: Notebook, sources: Books, web: Globe, page: FileText, code: TerminalWindow, other: Wrench,
};

/** The learner's open/closed choice per timeline, for the life of the page. The transcript
 *  subtree remounts (a thread switch, a runtime rebuild), and a choice held only in component
 *  state would snap back to the default each time. */
const choices = new Map<string, boolean>();

type ContentPart = WorkingPartLike & { status?: { type?: string } };

/** A step is active while the turn is still on it: the thought being streamed, or the call that
 *  has no result yet. A finished call that nothing has followed yet is not "active" — the model is
 *  between steps, and the working indicator under the transcript already says so. */
function activeIndex(content: readonly ContentPart[], indices: readonly number[], running: boolean): number | null {
  const last = indices[indices.length - 1];
  if (!running || last === undefined || last !== content.length - 1) return null;
  const part = content[last]!;
  return isThoughtPart(part) || part.result === undefined ? last : null;
}

/** Whether anything visible follows this run in the message: prose with characters in it, a block,
 *  anything that isn't a blank text part. */
export function followedByContent(content: readonly ContentPart[], indices: readonly number[]): boolean {
  const last = indices[indices.length - 1];
  if (last === undefined) return false;
  return content.slice(last + 1).some((p) => {
    const part = p as { type?: string; text?: string };
    return !(part.type === 'text' && (part.text ?? '').trim() === '');
  });
}

function WorkingTimeline({ indices }: { indices: readonly number[] }) {
  const messageId = useMessage((m) => m.id);
  const turnRunning = useMessage((m) => m.status?.type === 'running');
  const content = useMessage((m) => m.content) as readonly ContentPart[];
  const listId = useId();
  const key = `${messageId}#${indices[0]}`;
  const [choice, setChoice] = useState<boolean | undefined>(() => choices.get(key));
  // This run is live while the turn runs AND nothing has come after it yet. Once the reply (or a
  // block) starts below it, it folds to its summary, so the prose reads without a wall of steps
  // above it and doesn't jump when the turn ends. A blank text part (a text block just opened, no
  // characters yet) doesn't count as the reply starting. A choice the learner made wins either way.
  const running = turnRunning && !followedByContent(content, indices);
  const open = choice ?? running;

  const steps = buildSteps(indices.map((i) => ({ index: i, part: content[i]! })).filter((s) => isWorkingPart(s.part)));
  const { title, breakdown } = summarizeSteps(steps.map((s) => stepFacts(s.part)), running);
  const active = activeIndex(content, indices, running);
  const activePart = active === null ? null : content[active]!;
  const activeLabel = activePart === null ? '' : isThoughtPart(activePart)
    ? 'thinking…' : toolLabel(activePart.toolName ?? '', 'pending');

  // One polite announcement per step change. The region mounts empty and is filled in an effect:
  // text that is already there when a live region appears is usually not read out.
  const [said, setSaid] = useState('');
  useEffect(() => { setSaid(running ? activeLabel : ''); }, [running, activeLabel]);

  const toggle = () => {
    choices.set(key, !open);
    setChoice(!open);
  };

  return (
    <div className="timeline" data-running={running ? 'true' : undefined}>
      <button type="button" className="timeline-toggle" aria-expanded={open} aria-controls={listId} onClick={toggle}>
        <CaretRight className="timeline-caret" size={12} weight="bold" aria-hidden="true" />
        <span className="timeline-title">{title}</span>
        {breakdown && <span className="timeline-breakdown">{breakdown}</span>}
      </button>
      {running && <span className="visually-hidden" role="status">{said}</span>}
      <ol id={listId} className="timeline-steps" hidden={!open}>
        {steps.map((step) => {
          const isActive = active !== null && step.indices.includes(active);
          return isThoughtPart(step.part)
            ? <ReasoningStep key={step.indices[0]} text={step.part.text ?? ''} active={isActive} />
            : <ToolStep key={step.indices[0]} step={step} active={isActive} />;
        })}
      </ol>
    </div>
  );
}

function StepRow({ facts, active, children }: { facts: StepFacts; active: boolean; children: ReactNode }) {
  const Icon = facts.failed ? WarningCircle : ICONS[facts.kind];
  return (
    <li
      className="timeline-step"
      data-kind={facts.kind}
      data-state={facts.failed ? 'failed' : active ? 'active' : 'done'}
      aria-current={active ? 'step' : undefined}
    >
      <span className="timeline-marker" aria-hidden="true"><Icon size={12} weight="bold" /></span>
      <div className="timeline-body">{children}</div>
    </li>
  );
}

/** A thought. Claude 5 often returns the thinking block with empty display text: there is nothing
 *  to open, so the row is a plain "Thought", never an expander onto a blank. */
function ReasoningStep({ text, active }: { text: string; active: boolean }) {
  const bodyId = useId();
  const [open, setOpen] = useState(false);
  const clean = scrubModelArtifacts(text).trim();
  const label = active ? 'Thinking…' : 'Thought';
  return (
    <StepRow facts={{ kind: 'thought', failed: false }} active={active}>
      {clean ? (
        <>
          <button type="button" className="timeline-step-toggle" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
            {label}
            <CaretRight className="timeline-caret" size={10} weight="bold" aria-hidden="true" />
          </button>
          <p id={bodyId} className="timeline-thought" hidden={!open}>{clean}</p>
        </>
      ) : (
        <span className="timeline-label">{label}</span>
      )}
    </StepRow>
  );
}

/** The code a web search ran to filter its results, behind a button: it is plumbing most readers
 *  skip, but it is the one place to see exactly what the provider did with the results. */
function CodeRun({ run }: { run: ContentPart }) {
  const bodyId = useId();
  const [open, setOpen] = useState(false);
  const source = codeOf(run);
  const failure = toolFailure(run.result, run.isError);
  const label = failure.failed ? 'code run failed' : run.result === undefined ? 'running code…' : 'ran code';
  if (!source) return <span className={`timeline-detail${failure.failed ? ' timeline-error' : ''}`}>{label}</span>;
  return (
    <>
      <button type="button" className="timeline-step-toggle" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
        <span className={failure.failed ? 'timeline-error' : undefined}>{label}</span>
        <CaretRight className="timeline-caret" size={10} weight="bold" aria-hidden="true" />
      </button>
      <pre id={bodyId} className="timeline-code" hidden={!open}><code>{source}</code></pre>
      {failure.failed && failure.errorText && <span className="timeline-error">{failure.errorText}</span>}
    </>
  );
}

function ToolStep({ step, active }: { step: Step<ContentPart>; active: boolean }) {
  const part = step.part;
  const facts = stepFacts(part);
  const detail = [
    facts.detail,
    facts.resultCount !== undefined ? `${facts.resultCount} ${facts.resultCount === 1 ? 'result' : 'results'}` : undefined,
  ].filter(Boolean).join(' · ');
  return (
    <StepRow facts={facts} active={active}>
      <ToolStatusChip toolName={part.toolName} args={part.args} result={part.result} isError={part.isError} plain />
      {detail && <span className="timeline-detail">{detail}</span>}
      {facts.failed && facts.errorText && <span className="timeline-error">{facts.errorText}</span>}
      {step.code.map((run, i) => <CodeRun key={i} run={run} />)}
    </StepRow>
  );
}

/** A graded block or UI tool, or the status chip when none is registered under that name. GroupedParts
 *  hands leaves a `toolUI` read from a snapshot of the tool registry taken at render time, and the
 *  registry fills in an effect — a block first painted before that came out as a status chip and
 *  stayed one. Reading the registry through a subscription, as MessagePrimitive.Parts does, picks
 *  the card up the moment it registers. */
function RegisteredTool({ part }: { part: Extract<EnrichedPartState, { type: 'tool-call' }> }) {
  const Render = useAuiState((s) => s.tools.toolUIs[part.toolName]?.[0]?.render) ?? ToolStatusChip;
  return <Render {...part} />;
}

/** The parts of one assistant message: working steps grouped into timelines, everything else as
 *  it always rendered. MessagePrimitive.GroupedParts does the adjacent-run grouping and
 *  `workingGroupBy` is the whole rule; the timeline draws its own rows from the message content
 *  (it needs every step's state at once, which per-part leaves cannot see). */
export function AssistantParts() {
  return (
    <MessagePrimitive.GroupedParts groupBy={workingGroupBy} indicator="never">
      {({ part }) => {
        switch (part.type) {
          case 'group-working':
            return <WorkingTimeline indices={part.indices} />;
          case 'text':
            return <MarkdownText />;
          case 'tool-call':
            // Only a graded block or UI tool reaches here; every other call is in a timeline.
            return <RegisteredTool part={part} />;
          case 'data':
            return part.name === 'aside' ? <AsidePart data={part.data} /> : null;
          default:
            return null;
        }
      }}
    </MessagePrimitive.GroupedParts>
  );
}
