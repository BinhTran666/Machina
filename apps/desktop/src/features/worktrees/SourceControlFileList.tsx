import { FileText } from "lucide-react";
import { cn } from "../../design-system/cn";
import { TruncatedLabel } from "../../design-system/primitives";
import type { ChangedFileEntry } from "./model";

const FILE_STATUS_META: Readonly<
  Record<ChangedFileEntry["status"], { label: string; code: string; className: string }>
> = {
  added: { label: "Added", code: "A", className: "text-diff-add-fg" },
  modified: { label: "Modified", code: "M", className: "text-git-modified" },
  deleted: { label: "Deleted", code: "D", className: "text-diff-del-fg" },
};

function splitFilePath(fullPath: string): { readonly dir: string; readonly name: string } {
  const slashIndex = fullPath.lastIndexOf("/");
  if (slashIndex === -1) return { dir: "", name: fullPath };
  return { dir: fullPath.slice(0, slashIndex), name: fullPath.slice(slashIndex + 1) };
}

export function SourceControlFileList({ files }: { files: readonly ChangedFileEntry[] }) {
  return (
    <ul className="flex flex-col gap-0.5 px-2 pb-3">
      {files.map((file) => {
        const { dir, name } = splitFilePath(file.path);
        const meta = FILE_STATUS_META[file.status];
        return (
          <li
            key={file.path}
            className="flex min-w-0 flex-col gap-0.5 rounded-sm px-2 py-1 transition-colors hover:bg-elevated"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <FileText className={cn("size-3.5 shrink-0", meta.className)} aria-hidden="true" />
              <TruncatedLabel text={name} className="flex-1 text-xs font-medium text-fg" />
              <span className="shrink-0 font-mono text-xs tabular-nums">
                <span className="text-diff-add-fg">+{file.additions}</span>{" "}
                <span className="text-diff-del-fg">-{file.deletions}</span>
              </span>
              <span
                aria-label={meta.label}
                title={meta.label}
                className={cn(
                  "w-4 shrink-0 text-center font-mono text-xs font-semibold",
                  meta.className,
                )}
              >
                {meta.code}
              </span>
            </div>
            {dir ? <TruncatedLabel text={dir} className="pl-5 text-xs text-fg-muted" /> : null}
          </li>
        );
      })}
    </ul>
  );
}
