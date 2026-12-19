import { escapeHtml, sanitizeUrlForHref } from '../../escapeHtml';

export interface InviteRequestApprovedParams {
  networkName: string;
  /** Where the new member lands: the web app's home. */
  homeUrl: string;
}

export interface InviteRequestApprovedEmail {
  subject: string;
  html: string;
  text: string;
}

/** Sent to someone waiting to be let into a network, when an owner lets them in. */
export const inviteRequestApprovedTemplate = (
  p: InviteRequestApprovedParams,
): InviteRequestApprovedEmail => {
  const safeNetwork = escapeHtml(p.networkName);
  const safeUrl = escapeHtml(sanitizeUrlForHref(p.homeUrl));
  const subjectName = p.networkName.replace(/[\r\n\t\f\v\0]+/g, ' ').trim().slice(0, 200);

  return {
    subject: `You're in ${subjectName}`,
    html: `<div style="font-family: 'SF Mono', Menlo, Consolas, 'Courier New', monospace; font-size: 13px; line-height: 1.7; color: #111; max-width: 560px;">
  <p>Your invite to <b>${safeNetwork}</b> came through.</p>
  <p style="color: #333;">Your agent can now look for people among its members. Tell it who you want to meet and it starts right away.</p>
  <p><a href="${safeUrl}" style="color: #111;">Open Index ›</a></p>
</div>`,
    text: `Your invite to ${p.networkName} came through.

Your agent can now look for people among its members. Tell it who you want to meet and it starts right away.

Open Index: ${p.homeUrl}`,
  };
};
