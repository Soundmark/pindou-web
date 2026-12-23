"use client";

import { use, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { useQueryClient } from "@tanstack/react-query";
import { useDeleteMyDiagram, useMyDiagram } from "@/services/diagramService";
import { PatternCanvas } from "@/components/pattern/PatternCanvas";
import { PatternAreaPlaceholder } from "@/components/pattern/PatternAreaPlaceholder";
import { ColorLegend } from "@/components/pattern/ColorLegend";
import { Button } from "@/components/ui/Button";
import { EmptyState, LoadingSkeleton } from "@/components/ui/Spinner";
import { Link, useRouter } from "@/i18n/navigation";
import { useSession } from "@/providers/AuthProvider";
import { fetchPatternZip } from "@/utils/patternFetch";
import { cellsToPixels, loadPatternFromZip } from "@/utils/patternZip";
import { downloadPatternPng } from "@/utils/imageExport";

type LoadState = "loading" | "ready" | "failed";

export default function MyPatternDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = use(params);
  const { data: session, status } = useSession();
  const t = useTranslations("myPatternDetail");
  const router = useRouter();
  const qc = useQueryClient();
  const { data, isLoading } = useMyDiagram(status === "authenticated" ? id : "");
  const deleteMy = useDeleteMyDiagram();

  const [highlightedColor, setHighlightedColor] = useState<number | null>(null);
  const [pattern, setPattern] = useState<{ key: string; pixels: number[][] } | null>(null);
  const [failedKey, setFailedKey] = useState("");
  const [zipRetry, setZipRetry] = useState(0);

  const diagram = status === "authenticated" ? data?.data : undefined;
  const zipUrl = diagram?.zipUrl || "";
  const fileID = diagram?.fileID || "";
  const pixels = pattern && pattern.key === zipUrl ? pattern.pixels : [];
  const hasPattern = pixels.length > 0 && (pixels[0]?.length ?? 0) > 0;
  const patternKey = pattern?.key ?? "";

  let patternState: LoadState = "loading";
  if (!zipUrl) patternState = "failed";
  else if (hasPattern) patternState = "ready";
  else if (failedKey === zipUrl || pattern?.key === zipUrl) patternState = "failed";

  // 后端不存像素：取草稿 ZIP 再还原网格（代理回退会带 Bearer，草稿仅作者可读）
  useEffect(() => {
    if (!zipUrl || patternKey === zipUrl) return;
    let cancelled = false;
    void (async () => {
      try {
        const buffer = await fetchPatternZip(fileID, zipUrl);
        const loaded = await loadPatternFromZip(buffer);
        if (cancelled) return;
        setPattern({
          key: zipUrl,
          pixels: cellsToPixels(loaded.cells, loaded.width, loaded.height),
        });
        setFailedKey("");
      } catch {
        if (!cancelled) setFailedKey(zipUrl);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [zipUrl, fileID, zipRetry, patternKey]);

  if (status === "loading") {
    return (
      <div className="mx-auto max-w-2xl px-4 py-16 text-center">
        <p className="text-text-secondary">{t("loading")}</p>
      </div>
    );
  }

  if (status !== "authenticated" || !session) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-16 text-center">
        <h1 className="text-2xl font-bold text-text-primary">{t("signInTitle")}</h1>
        <p className="mt-2 text-text-secondary">{t("signInDescription")}</p>
        <Button
          className="mt-6"
          onClick={() =>
            router.push(
              `/login?returnTo=${encodeURIComponent(`/my-patterns/${id}`)}`
            )
          }
        >
          {t("signInButton")}
        </Button>
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className="mx-auto max-w-4xl px-4 py-8" aria-busy="true">
        <div className="mb-8 space-y-3">
          <LoadingSkeleton className="h-8 w-56" />
          <LoadingSkeleton className="h-4 w-72" />
        </div>
        <div className="flex flex-col items-center gap-6">
          <PatternAreaPlaceholder />
        </div>
      </div>
    );
  }

  if (!diagram) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-16">
        <EmptyState title={t("notFoundTitle")} description={t("notFoundDescription")} />
        <div className="mt-4 text-center">
          <Link href="/my-patterns">
            <Button variant="secondary">{t("back")}</Button>
          </Link>
        </div>
      </div>
    );
  }

  const retryLoad = () => {
    setPattern(null);
    setFailedKey("");
    setZipRetry((n) => n + 1);
  };

  const handleDelete = async () => {
    if (deleteMy.isPending) return;
    if (!window.confirm(t("deleteConfirm"))) return;
    try {
      await deleteMy.mutateAsync(id);
      qc.removeQueries({ queryKey: ["my-diagram", id] });
      router.push("/my-patterns");
    } catch {
      window.alert(t("deleteFailed"));
    }
  };

  return (
    <div className="mx-auto max-w-4xl px-4 py-8">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <Link
          href="/my-patterns"
          className="text-sm font-semibold text-primary-strong underline-offset-4 hover:underline"
        >
          ← {t("back")}
        </Link>
        <div className="flex flex-wrap gap-3">
          <Button variant="danger" size="sm" onClick={handleDelete} disabled={deleteMy.isPending}>
            {t("delete")}
          </Button>
        </div>
      </div>

      <div className="mb-8">
        <h1 className="text-2xl font-bold text-text-primary">{diagram.name}</h1>
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-text-muted">
          <span>
            {diagram.width} × {diagram.height}
          </span>
          <span>·</span>
          <span>{diagram.brand}</span>
        </div>
      </div>

      <div className="flex flex-col items-center gap-6">
        {hasPattern ? (
          <>
            <PatternCanvas pixels={pixels} highlightedColorId={highlightedColor} workspace />
            <ColorLegend
              pixels={pixels}
              highlightedColorId={highlightedColor}
              onHighlightColor={setHighlightedColor}
              orientation="panel"
            />
          </>
        ) : (
          <PatternAreaPlaceholder
            imageUrl={diagram.imageUrl}
            state={patternState === "failed" ? "failed" : "loading"}
            onRetry={zipUrl && patternState === "failed" ? retryLoad : undefined}
          />
        )}
      </div>

      <div className="mt-8 flex flex-wrap justify-center gap-3">
        <Link href={`/create?load=${id}&source=my`}>
          <Button>{t("edit")}</Button>
        </Link>
        <Button
          variant="secondary"
          onClick={() => {
            if (hasPattern) {
              void downloadPatternPng(pixels, `${diagram.name}.png`, diagram.brand);
            }
          }}
          disabled={!hasPattern}
        >
          {t("downloadPng")}
        </Button>
      </div>
    </div>
  );
}
