import type { MissionReportTurnEvent, MissionReportTurnPort } from './reporter-types';

/** One milestone's demo as a report shows it. The urls are built by the binding from evidence ids, never from model text. */
export interface DemoShowing {
  milestoneId: string;
  /** The stored `screenshot` evidence, in step order. */
  shots: Array<{ evidenceId: string; url: string }>;
  /** The evidence page of the milestone. */
  evidenceUrl: string;
}

/** The demos a mission's next report should show (milestones reached since the last one). */
export interface DemoEmbedPort {
  showings(missionId: string): DemoShowing[];
}

const MAX_SHOWINGS = 3;
const MAX_SHOTS = 6;
/** A root-relative path (not `//host`) with nothing that can end a markdown link or start a new one. */
const SAFE_PATH = /^\/(?!\/)[^\s()<>[\]"'\\]*$/;
/** The rest of an absolute url under a configured origin: same character class as `SAFE_PATH`. */
const SAFE_REST = /^[^\s()<>[\]"'\\]*$/;

/** Builds the url check: a root-relative path, or a url under `baseOrigin` (an origin, no path). */
function safeUrl(baseOrigin: string | undefined): (url: string) => boolean {
  let origin: string | undefined;
  try {
    origin = baseOrigin === undefined ? undefined : new URL(baseOrigin).origin;
  } catch {
    origin = undefined;
  }
  return (url) =>
    SAFE_PATH.test(url) ||
    (origin !== undefined && url.startsWith(`${origin}/`) && SAFE_REST.test(url));
}

/**
 * The demo block of a report, as markdown: one image per screenshot (alt text is the step number,
 * never model or page text) and a link to the evidence page. Only a root-relative path, or a url
 * under the configured `baseOrigin`, is kept (`safeUrl`); anything else drops its shot, or its whole
 * showing when the evidence link is the unsafe one, so no url can forge markup or point off-site.
 * Pinned by `__tests__/demo-review.test.ts`, "report embed", and `demo-review-fixes.test.ts`.
 */
export function renderDemoSection(showings: readonly DemoShowing[], baseOrigin?: string): string {
  const safe = safeUrl(baseOrigin);
  const blocks: string[] = [];
  for (const s of showings.slice(0, MAX_SHOWINGS)) {
    if (!safe(s.evidenceUrl)) continue;
    const shots = s.shots
      .filter((x) => safe(x.url))
      .slice(0, MAX_SHOTS)
      .map((x, i) => `![step ${i + 1}](${x.url})`);
    if (shots.length === 0) continue;
    blocks.push([...shots, `Evidence: ${s.evidenceUrl}`].join('\n'));
  }
  return blocks.length === 0
    ? ''
    : `Demo (screenshots the mission reviewed itself):\n${blocks.join('\n\n')}`;
}

/**
 * Wraps the report turn so a milestone or daily report carries its demo: the section is appended to
 * the turn's final text after the personality wrote it (the model never sees or edits it). The
 * reporter (`MissionReporter`) is unchanged: it reads `done`, or the streamed text when there is none.
 * A port that throws adds nothing, so a missing demo never fails a report. The mission is
 * `input.missionId`, set by the reporter (`MissionReporter.#runTurn`); without it there is no
 * section. The session key is never parsed. `baseOrigin` is the origin absolute urls must share
 * (`renderDemoSection`).
 */
export function withDemoEmbed(
  turn: MissionReportTurnPort,
  demo: DemoEmbedPort,
  baseOrigin?: string,
): MissionReportTurnPort {
  return {
    runTurn(input) {
      const events = turn.runTurn(input);
      return (async function* (): AsyncGenerator<MissionReportTurnEvent> {
        const missionId = input.missionId;
        let section = '';
        try {
          section =
            missionId === undefined || missionId === ''
              ? ''
              : renderDemoSection(demo.showings(missionId), baseOrigin);
        } catch {
          section = '';
        }
        let streamed = false;
        let done = false;
        for await (const e of events) {
          if (e.type === 'text_delta') streamed = true;
          if (e.type === 'done' && typeof e.text === 'string' && section !== '') {
            done = true;
            yield { ...e, text: `${e.text}\n\n${section}` };
          } else {
            if (e.type === 'done') done = true;
            yield e;
          }
        }
        if (!done && streamed && section !== '')
          yield { type: 'text_delta', text: `\n\n${section}` };
      })();
    },
  };
}
