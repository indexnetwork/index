import { openLink } from '../bridge';
import { Avatar, InlineHead } from '../ui';

export type Profile = {
  id: string;
  url?: string;
  username?: string | null;
  name?: string | null;
  intro?: string | null;
  location?: string | null;
  avatar?: string | null;
  socials?: { label: string; value: string }[];
};

/** The owner's profile: what other people's agents read before suggesting a meeting. */
export function ProfileCard({ profile, missing = [] }: { profile: Profile; missing?: string[] }) {
  const gap = (field: string) => missing.includes(field);
  return (
    <>
      <div class="ix-pane-id" style={{ paddingRight: 22 }}>
        <Avatar person={profile} size="lg" />
        <div class="ix-pane-who">
          <div class="ix-pane-name">{profile.name || 'You'}</div>
          {profile.username && <div class="ix-pane-sub">index.network/{profile.username}</div>}
        </div>
      </div>
      <dl class="ix-fields">
        <dt>intro</dt>
        <dd>{profile.intro || <span class="ix-missing">{gap('intro') ? 'missing' : '—'}</span>}</dd>
        <dt>location</dt>
        <dd>{profile.location || <span class="ix-missing">{gap('location') ? 'missing' : '—'}</span>}</dd>
        <dt>links</dt>
        <dd>
          {profile.socials?.length
            ? profile.socials.map((s) => <div key={s.label}>{s.label} · <span class="ix-via">{s.value}</span></div>)
            : <span class="ix-missing">{gap('links') || gap('socials') ? 'missing' : '—'}</span>}
        </dd>
      </dl>
      {missing.length > 0 && (
        <p class="ix-note" style={{ padding: '0 20px' }}>
          other people&apos;s agents read this before suggesting a meeting. ask chatgpt to fill in what&apos;s missing.
        </p>
      )}
      {profile.url && (
        <div class="ix-foot"><button type="button" class="ix-link" onClick={() => openLink(profile.url!)}>open on index ›</button></div>
      )}
    </>
  );
}

/** get_my_profile and update_my_profile. */
export function ProfileView({ data }: { data: Record<string, unknown> }) {
  const profile = data.profile as Profile | undefined;
  return (
    <div class="ix-inline">
      <InlineHead open={{ page: 'profile' }} line="open my profile in index">profile</InlineHead>
      {profile ? <ProfileCard profile={profile} missing={(data.missing as string[] | undefined) ?? []} /> : <div class="ix-empty">no profile yet.</div>}
    </div>
  );
}
