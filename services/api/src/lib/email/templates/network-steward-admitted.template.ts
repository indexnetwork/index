import { escapeHtml, sanitizeUrlForHref } from '../../escapeHtml';

export interface NetworkStewardAdmittedParams {
  networkTitle: string;
  /** The network's page in the web app. */
  networkUrl: string;
}

export interface NetworkStewardAdmittedEmail {
  subject: string;
  html: string;
  text: string;
}

/** Sent to someone who waited on a network's waitlist, when they are let in. */
export const networkStewardAdmittedTemplate = (
  p: NetworkStewardAdmittedParams,
): NetworkStewardAdmittedEmail => {
  const safeNetwork = escapeHtml(p.networkTitle);
  const safeUrl = escapeHtml(sanitizeUrlForHref(p.networkUrl));
  const subjectName = p.networkTitle.replace(/[\r\n\t\f\v\0]+/g, ' ').trim().slice(0, 200);

  return {
    subject: `You're in ${subjectName}`,
    html: `<div style="font-family: 'SF Mono', Menlo, Consolas, 'Courier New', monospace; font-size: 13px; line-height: 1.7; color: #111; max-width: 560px;">
  <p>You're in <b>${safeNetwork}</b>. You were on its waitlist, and now you're a member.</p>
  <p style="color: #333;">Your agent can now look for people among its members.</p>
  <p><a href="${safeUrl}" style="color: #111;">Open ${safeNetwork} ›</a></p>
</div>`,
    text: `You're in ${p.networkTitle}. You were on its waitlist, and now you're a member.

Your agent can now look for people among its members.

Open it: ${p.networkUrl}`,
  };
};
