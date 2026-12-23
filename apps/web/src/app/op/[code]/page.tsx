import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";

import { SharedOpportunityPageBody } from "@/components/opportunity-page/OpportunityPageView";
import { getSharedOpportunityPage, type SharedOpportunityPage } from "@/services/opportunities";

/**
 * `/op/:code`: the shared copy of an opportunity page. No sign-in. It reads
 * only while both people agree; either can take it down.
 */
export default function SharedOpportunityPageRoute() {
  const { code = "" } = useParams();
  const [page, setPage] = useState<SharedOpportunityPage | null>(null);
  const [gone, setGone] = useState(false);

  useEffect(() => {
    let active = true;
    getSharedOpportunityPage(code).then(
      (res) => { if (active) { setPage(res); document.title = `${res.title} · Index`; } },
      () => { if (active) setGone(true); },
    );
    return () => { active = false; };
  }, [code]);

  const names = page?.parties.map((p) => p.name).filter(Boolean) ?? [];
  return (
    <div className="sv" style={{ minHeight: "100vh", height: "auto" }}>
      <div className="op-public" style={{ flex: 1 }}>
        <div className="top">
          <Link to="/">index</Link>
          {names.length === 2 && <small>shared by {names[0]} and {names[1]}</small>}
        </div>
        {page ? <SharedOpportunityPageBody page={page} />
          : <div className="op-wait" role="status">{gone ? "this page isn't shared, or it was taken down." : "opening…"}</div>}
        {page && (
          <div className="foot">
            found by their agents on Index · {new Date(page.foundAt).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })} · either of them can take this page down
          </div>
        )}
      </div>
    </div>
  );
}

export const Component = SharedOpportunityPageRoute;
