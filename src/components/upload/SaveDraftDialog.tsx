"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";

interface SaveDraftDialogProps {
  open: boolean;
  initialName?: string;
  submitting: boolean;
  error?: string | null;
  /** 已有草稿 id 时提示「再次保存会更新」 */
  updating?: boolean;
  onClose: () => void;
  onSubmit: (name: string) => void;
}

export function SaveDraftDialog({
  open,
  initialName = "",
  submitting,
  error,
  updating = false,
  onClose,
  onSubmit,
}: SaveDraftDialogProps) {
  const t = useTranslations("saveDraft");
  const [name, setName] = useState(initialName);
  // 打开时回填当前草稿名（渲染期同步，不触发级联渲染）
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setName(initialName);
  }

  const trimmed = name.trim();
  const canSubmit = Boolean(trimmed) && !submitting;

  return (
    <Modal open={open} onClose={submitting ? () => {} : onClose} title={t("title")}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (canSubmit) onSubmit(trimmed);
        }}
        className="flex flex-col gap-4"
      >
        <label className="flex flex-col gap-1.5">
          <span className="text-sm font-semibold text-text-primary">{t("name")}</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={50}
            required
            placeholder={t("namePlaceholder")}
            className="h-11 rounded-full border-[3px] border-clay-border bg-surface px-4 text-sm text-text-primary shadow-inset outline-none transition-colors focus:border-primary"
          />
        </label>

        {updating && <p className="text-xs text-text-muted">{t("updateHint")}</p>}

        {error && (
          <p
            role="alert"
            className="rounded-2xl border-[3px] border-coral bg-coral/20 px-4 py-2 text-sm font-semibold text-primary-strong"
          >
            {error}
          </p>
        )}

        <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:justify-end">
          <Button type="button" variant="ghost" onClick={onClose} disabled={submitting}>
            {t("cancel")}
          </Button>
          <Button type="submit" disabled={!canSubmit}>
            {submitting ? t("saving") : t("save")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
