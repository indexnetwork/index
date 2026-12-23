import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";

import { SharedOpportunityPageBody } from "@/components/opportunity-page/OpportunityPageView";
import { getSharedOpportunityPage, type SharedOpportunityPage } from "@/services/opportunities";

/**
 * `/op/:code`: the shared copy of an opportunity page. No sign-in. It reads
 * while either person shares it.
 */
export default function SharedOpportunityPageRoute() {
  const { code = "" } = useParams();
  const [page, setPage] = useState<SharedOpportunityPage | null>(null);
  const [gone, setGone] = useState(false);

  useEffect(() => {
    let active = true;
    getSharedOpportunityPage(code).then(
      (res) => { if (active) { setPage(res); document.title = `${res.parties.map((p) => p.name).join(" and ")} · Index`; } },
      () => { if (active) setGone(true); },
    );
    return () => { active = false; };
  }, [code]);

  const by = page?.sharedBy ?? [];
  return (
    <div className="sv" style={{ minHeight: "100vh", height: "auto" }}>
      <div className="op-public" style={{ flex: 1 }}>
        <div className="top">
          <Link to="/">index</Link>
          {by.length > 0 && <small>shared by {by.join(" and ")}</small>}
        </div>
        {page ? <SharedOpportunityPageBody page={page} code={code} />
          : <div className="op-wait" role="status">{gone ? "this page isn't shared, or sharing was stopped." : "opening…"}</div>}
        {page && (
          <div className="foot">
            found by their agents on Index · {new Date(page.foundAt).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })} · whoever shared it can stop sharing
          </div>
        )}
      </div>
    </div>
  );
}

export const Component = SharedOpportunityPageRoute;
