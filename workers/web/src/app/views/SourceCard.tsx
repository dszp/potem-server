import type { FeedSource } from "../../sync/feed.ts";
import { instantLabel, sourceOpenUrl } from "../model.ts";
import { adapterIcon } from "./icons.tsx";
import { LinkedText } from "./LinkedText.tsx";

/** The adapter's icon and display name: what a row shows in place of the mark link's chip. */
export function SourceBadge({ source }: { source: Pick<FeedSource, "adapter" | "name"> }) {
  const Icon = adapterIcon(source.adapter);
  return (
    <span className="source-badge">
      <Icon /> {source.name}
    </span>
  );
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/**
 * The detail pane's card for a task an adapter owns: "Open in <name>" when the
 * source has a URL, its badge otherwise, then the adapter's comments. Comments
 * are untrusted text; only http:, https: and mailto: URLs in them become links.
 * Read-only: the mark link and the comments can't be changed here.
 */
export function SourceCard({ source, timeZone, synced }: { source: FeedSource; timeZone: string; synced?: SyncedAdapter }) {
  const line = synced ? syncedLine(synced.name, synced.fields) : null;
  const href = sourceOpenUrl(source);
  const Icon = adapterIcon(source.adapter);
  return (
    <section className="card source">
      <p className="detail-line">
        {href !== null ? (
          <>
            <Icon />{" "}
            <a href={href} target="_blank" rel="noopener noreferrer">
              Open in {source.name}
            </a>
          </>
        ) : (
          <SourceBadge source={source} />
        )}
      </p>
      {line !== null && <p className="muted small">{line}</p>}
      {source.body_unreadable && <p className="muted small">The note couldn't be read, so it may be out of date.</p>}
      {source.comments.length > 0 && (
        <ul className="source-comments" aria-label="Comments">
          {source.comments.map((c, i) => {
            const at = instantLabel(c.at, timeZone);
            return (
              <li key={i}>
                <p className="comment-head small muted">
                  {c.author.trim() === "" ? "Unknown author" : c.author}
                  {at !== null && ` · ${at}`}
                  {c.edited_at !== null && " · edited"}
                </p>
                <p className="comment-text">
                  <LinkedText text={c.text} />
                </p>
              </li>
            );
          })}
        </ul>
      )}
      {source.comments_dropped > 0 && (
        <p className="muted small">
          {source.comments_dropped} earlier {plural(source.comments_dropped, "comment isn't", "comments aren't")} shown.
        </p>
      )}
    </section>
  );
}

/** The adapter a task's source belongs to, as /sync/info lists it: its display name and `synced_fields`. */
export interface SyncedAdapter {
  name: string;
  fields: readonly string[];
}

// The fields an adapter can keep in step (SYNC-API 5.8), in the order the line names them.
const SYNCED_LABELS: readonly (readonly [string, string])[] = [
  ["title", "title"],
  ["status", "status"],
  ["due", "due date"],
  ["body", "note"],
];

/** "Title, due date and note are kept in step with <name>."; null when none of the fields is one the page knows. */
export function syncedLine(name: string, fields: readonly string[]): string | null {
  const names = SYNCED_LABELS.filter(([id]) => fields.includes(id)).map(([, label]) => label);
  if (names.length === 0) return null;
  const list = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return `${list.charAt(0).toUpperCase()}${list.slice(1)} ${names.length === 1 ? "is" : "are"} kept in step with ${name}.`;
}
