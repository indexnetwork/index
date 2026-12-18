import { escapeHtml, sanitizeUrlForHref } from '../../escapeHtml';

export interface InviteRequestApprovedParams {
  networkName: string;
  /** Where the new member lands: the rest of first run, how it works and their first intent. */
  startUrl: string;
}

export interface InviteRequestApprovedEmail {
  subject: string;
  html: string;
  text: string;
}

/** Sent to someone who asked for an invite, when an owner lets them in. */
export const inviteRequestApprovedTemplate = (
  p: InviteRequestApprovedParams,
): InviteRequestApprovedEmail => {
  const safeNetwork = escapeHtml(p.networkName);
  const safeUrl = escapeHtml(sanitizeUrlForHref(p.startUrl));
  const subjectName = p.networkName.replace(/[\r\n\t\f\v\0]+/g, ' ').trim().slice(0, 200);

  return {
    subject: `You're in ${subjectName}`,
    html: `<div style="font-family: Arial, sans-serif;">
  <p>Your invite to <strong>${safeNetwork}</strong> came through.</p>
  <p>Your agent can now look for people among its members. Tell it who you want to meet and it starts right away.</p>
  <p><a href="${safeUrl}">Open Index</a></p>
  <div style="margin-top: 20px; text-align: center;">
    <img src="https://index.network/logo.png" alt="Index" style="height: 24px; opacity: 0.5;" />
  </div>
</div>`,
    text: `Your invite to ${p.networkName} came through.

Your agent can now look for people among its members. Tell it who you want to meet and it starts right away.

Open Index: ${p.startUrl}`,
  };
};
