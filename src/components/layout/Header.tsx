"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { CircleUserRound, FolderHeart, Images, SquarePlus, Tags } from "lucide-react";
import { Link, usePathname, useRouter } from "@/i18n/navigation";
import { useAuth } from "@/providers/AuthProvider";
import { Button } from "@/components/ui/Button";
import { LanguageSwitcher } from "@/components/layout/LanguageSwitcher";
import { ProfileEditor } from "@/components/auth/ProfileEditor";

function Navigation({ mobile }: { mobile: boolean }) {
  const { session, user } = useAuth();
  const pathname = usePathname();
  const t = useTranslations("header");
  const gallery = { href: "/gallery", label: t("navGallery"), Icon: Images };
  const create = { href: "/create", label: t("navCreate"), Icon: SquarePlus };
  const links = [
    ...(mobile ? [gallery, create] : [create, gallery]),
    ...(mobile || session ? [{ href: "/my-patterns", label: t("navMyPatterns"), Icon: FolderHeart }] : []),
    ...(user?.isAdmin ? [{ href: "/admin/tags", label: t("navAdminTags"), Icon: Tags }] : []),
  ];

  return (
    <nav
      aria-label={t("navigation")}
      className={mobile
        ? "sticky bottom-0 z-40 flex shrink-0 gap-1 border-t-2 border-clay-border bg-surface px-2 pt-1.5 pb-[calc(0.375rem+env(safe-area-inset-bottom))] shadow-[0_-4px_16px_rgba(160,118,124,0.1)] lg:hidden"
        : "hidden items-center gap-3 lg:flex"}
    >
      {links.map(({ href, label, Icon }) => {
        const active = pathname.startsWith(href) || (href === "/gallery" && pathname.startsWith("/patterns/"));
        return (
          <Link
            key={href}
            href={href}
            aria-current={active ? "page" : undefined}
            className={`transition-colors ${mobile
              ? "flex min-h-13 flex-1 flex-col items-center justify-center gap-1 rounded-2xl text-center text-xs leading-tight font-semibold"
              : "rounded-full px-3 py-1.5 text-sm"
            } ${active
              ? "bg-primary/15 font-bold text-primary-strong"
              : "text-text-secondary hover:text-text-primary"
            }`}
          >
            {mobile && <Icon aria-hidden className="size-5" />}
            {label}
          </Link>
        );
      })}
    </nav>
  );
}

export function MobileNavigation() {
  return <Navigation mobile />;
}

export function Header() {
  const { session, signOut } = useAuth();
  const pathname = usePathname();
  const router = useRouter();
  const t = useTranslations("header");
  const tc = useTranslations("common");
  const [profileOpen, setProfileOpen] = useState(false);

  const handleSignOut = () => {
    signOut();
    router.push("/gallery");
  };

  return (
    <header className="sticky top-0 z-50 border-b-[3px] border-clay-border bg-background shadow-[0_4px_12px_rgba(214,120,138,0.08)]">
      <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-2 px-3 sm:px-4">
        <div className="flex items-center gap-6">
          <Link
            href="/gallery"
            className="font-heading text-xl font-semibold text-primary-strong transition-transform hover:animate-wobble"
          >
            Pindou
          </Link>
          <Navigation mobile={false} />
        </div>
        <div className="flex min-w-0 items-center gap-1 sm:gap-3">
          {session ? (
            <>
              <button
                type="button"
                onClick={() => setProfileOpen(true)}
                aria-label={t("editProfile")}
                title={t("editProfile")}
                className="flex h-11 min-w-11 items-center justify-center gap-2 rounded-full px-2 text-sm text-text-secondary hover:text-text-primary"
              >
                {session.user?.image ? (
                  <img src={session.user.image} alt="" className="size-7 shrink-0 rounded-full" />
                ) : (
                  <CircleUserRound aria-hidden className="size-6 shrink-0" />
                )}
                <span className="hidden max-w-40 truncate underline-offset-4 hover:underline min-[380px]:block">
                  {session.user?.name}
                </span>
              </button>
              <Button
                onClick={handleSignOut}
                aria-label={tc("signOut")}
                variant="secondary"
                size="sm"
                className="shrink-0 max-lg:hidden"
              >
                {tc("signOut")}
              </Button>
            </>
          ) : (
            pathname !== "/login" && (
              <Button
                onClick={() => router.push(`/login?returnTo=${encodeURIComponent(pathname)}`)}
                size="sm"
                className="max-lg:h-11"
              >
                {tc("signIn")}
              </Button>
            )
          )}
          <LanguageSwitcher size="sm" />
        </div>
      </div>
      <ProfileEditor
        open={profileOpen}
        onClose={() => setProfileOpen(false)}
        onSignOut={() => {
          setProfileOpen(false);
          handleSignOut();
        }}
      />
    </header>
  );
}
