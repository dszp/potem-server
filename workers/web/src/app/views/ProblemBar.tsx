import type { MirrorStore } from "../../sync/store.ts";
import { adapterProblems } from "../model.ts";
import { useStoreKey } from "../use-store.ts";
import { RouteLink } from "./RouteLink.tsx";

/**
 * What needs the owner across the top of the window: one line per adapter
 * problem, each linking to that adapter's settings. Hidden for the adapter
 * whose settings are open (`current`), which say the same.
 */
export function ProblemBar({ store, current }: { store: MirrorStore; current: string | null }) {
  useStoreKey(store, "adapters");
  const problems = adapterProblems(store.adapters()).filter((p) => p.id !== current);
  if (problems.length === 0) return null;
  return (
    <div className="problem-bar" role="status">
      {problems.map((p) => (
        <p key={p.id}>
          <span>{p.text}</span>{" "}
          <RouteLink to={{ view: "adapter", id: p.id }}>Open settings</RouteLink>
        </p>
      ))}
    </div>
  );
}
