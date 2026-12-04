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
export function SourceCard({ source, timeZone }: { source: FeedSource; timeZone: string }) {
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

/**
 * The marker beside a field the task's adapter keeps in step with its source
 * (SYNC-API 5.8 `synced_fields`): an edit there reaches the source. `name` is
 * the adapter's display name.
 */
export function SharedMark({ field, name }: { field: string; name: string }) {
  return (
    <span className="shared-mark" data-synced-field={field} aria-label={`Shared with ${name}`} title={`Shared with ${name}`}>
      Shared
    </span>
  );
}
