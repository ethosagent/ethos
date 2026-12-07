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
/** An absolute http(s) url or a root-relative path with nothing that can end a markdown link or start a new one. */
const SAFE_URL = /^(?:https?:\/\/|\/)[^\s()<>[\]"'\\]*$/;
/** The report turn's session key, `mission:<id>:report:<row>:a<n>` (`MissionReporter.#runTurn`). */
const REPORT_SESSION = /^mission:([^:]+):report:/;

/**
 * The demo block of a report, as markdown: one image per screenshot (alt text is the step number,
 * never model or page text) and a link to the evidence page. A url that is not plainly safe drops its
 * shot, or its whole showing when the evidence link is the unsafe one, so no url can forge markup.
 * Pinned by `__tests__/demo-review.test.ts`, "report embed".
 */
export function renderDemoSection(showings: readonly DemoShowing[]): string {
  const blocks: string[] = [];
  for (const s of showings.slice(0, MAX_SHOWINGS)) {
    if (!SAFE_URL.test(s.evidenceUrl)) continue;
    const shots = s.shots
      .filter((x) => SAFE_URL.test(x.url))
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
 * A port that throws adds nothing, so a missing demo never fails a report.
 */
export function withDemoEmbed(
  turn: MissionReportTurnPort,
  demo: DemoEmbedPort,
): MissionReportTurnPort {
  return {
    runTurn(input) {
      const events = turn.runTurn(input);
      return (async function* (): AsyncGenerator<MissionReportTurnEvent> {
        const missionId = REPORT_SESSION.exec(input.sessionKey)?.[1];
        let section = '';
        try {
          section = missionId === undefined ? '' : renderDemoSection(demo.showings(missionId));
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
