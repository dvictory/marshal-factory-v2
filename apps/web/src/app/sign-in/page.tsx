import { GitHubMark } from "@/components/brand/github-mark";
import { StandaloneHeading, StandalonePage } from "@/components/standalone-page";
import { Button } from "@/components/ui/button";
import { returnPath } from "@/lib/return-path";
import { signInWithGitHub } from "./actions";
import { PasskeySignIn } from "./passkey-sign-in";
import { pageTitle } from "@/lib/page-title";
import { ownerBoundAt } from "@factory/db";
import { authConfig } from "../../auth";
import { db } from "../../services";
import { OAuthAppUrls } from "./oauth-app-urls";

export const metadata = pageTitle("Sign in");

export const dynamic = "force-dynamic";

/**
 * The URLs the owner registers on the GitHub OAuth app, from the same base URL Better Auth signs in with. Null once an owner
 * is bound, since a working sign-in proves the OAuth app already holds them, and null when the factory cannot tell.
 */
async function oauthAppUrls(): Promise<{ homepage: string; callback: string } | null> {
  try {
    if (await ownerBoundAt(db().db)) return null;
    const { origin } = new URL(authConfig(process.env).baseURL);
    return { homepage: origin, callback: `${origin}/api/auth/callback/github` };
  } catch {
    return null;
  }
}

export default async function SignIn({ searchParams }: { searchParams: Promise<{ next?: string | string[] }> }) {
  const next = returnPath((await searchParams).next);
  const urls = await oauthAppUrls();
  return (
    <StandalonePage>
      <StandaloneHeading title="Sign in to Marshal Factory">Coding agents run each of your team&apos;s jobs in a cloud sandbox and hand back a PR.</StandaloneHeading>
      <div className="flex flex-col gap-2">
        <form action={signInWithGitHub}>
          {next && <input type="hidden" name="next" value={next} />}
          <Button type="submit" size="lg" className="press w-full">
            <GitHubMark />
            Sign in with GitHub
          </Button>
        </form>
        <PasskeySignIn next={next} />
      </div>
      <p className="text-xs text-faint-foreground">Only the owner and invited members can sign in.</p>
      {urls ? <OAuthAppUrls {...urls} /> : null}
    </StandalonePage>
  );
}
