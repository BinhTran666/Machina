import { defineFixture } from "../../../component-fixtures/define-fixture";
import { TranscriptLink } from "./TranscriptLink";

function menu(width: number) {
  return defineFixture({
    width,
    render: () => (
      <div className="flex h-64 items-end gap-4 bg-canvas p-3 text-sm">
        <TranscriptLink
          label="Review discussion"
          href="https://github.com/Machina-corp/Machina/pull/41#discussion_r5096163808"
        />
        <TranscriptLink label="Email" href="mailto:dev@example.org" />
      </div>
    ),
    interact: (frame) => frame.querySelector<HTMLAnchorElement>("a")?.click(),
  });
}
export const linkMenu = menu(460);
export const narrowMenu = menu(320);
