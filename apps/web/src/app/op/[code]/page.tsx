import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";

import { SharedOpportunityPageBody } from "@/components/opportunity-page/OpportunityPageView";
import { getSharedOpportunityPage, type SharedOpportunityPage } from "@/services/opportunities";

/**
 * `/op/:code`: what an opportunity page's link shows: the notes and files
 * marked for anyone with the link. No sign-in.
 */
export default function SharedOpportunityPageRoute() {
  const { code = "" } = useParams();
  const [page, setPage] = useState<SharedOpportunityPage | null>(null);
  const [gone, setGone] = useState(false);

  useEffect(() => {
    let active = true;
    getSharedOpportunityPage(code).then(
      (res) => { if (active) { setPage(res); document.title = "shared on Index"; } },
      () => { if (active) setGone(true); },
    );
    return () => { active = false; };
  }, [code]);

  const by = [...new Set(page?.items.map((item) => item.byName).filter(Boolean) ?? [])];
  return (
    <div className="sv" style={{ minHeight: "100vh", height: "auto" }}>
      <div className="op-public" style={{ flex: 1 }}>
        <div className="top">
          <Link to="/">index</Link>
          {by.length > 0 && <small>shared by {by.join(" and ")}</small>}
        </div>
        {page ? <SharedOpportunityPageBody page={page} code={code} />
          : <div className="op-wait" role="status">{gone ? "nothing is shared at this link." : "opening…"}</div>}
        {page && (
          <div className="foot">
            shared on Index · whoever added something can take it back
          </div>
        )}
      </div>
    </div>
  );
}

export const Component = SharedOpportunityPageRoute;
