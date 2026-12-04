/**
 * [INPUT]: api.hasApiKey / setApiKey；store.settings / saveSettings；modelResolve.defaultProviderId；Tooltip
 * [OUTPUT]: NO_AUTO、DefaultButton（设为全局默认 / 设为全部默认）、KeyField（可回落到共用 Key）、KeyRow（已存态 + 更换/删除）
 * [POS]: 设置里所有「API Key 输入」与「默认模型按钮」的单一实现；ProviderEditor / CloudAsrEditor / TtsSettings / ModelSettings 共用
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useEffect, useRef, useState } from "react";
import { Check, Trash2 } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { api } from "../lib/api";
import { useT } from "../lib/i18n";
import { defaultProviderId } from "../lib/modelResolve";
import type { Settings } from "../lib/settings";
import { useStore } from "../store";
import { Tooltip } from "./Tooltip";

export const NO_AUTO = { autoCapitalize: "off", autoCorrect: "off", spellCheck: false } as const;

/** 清空所有功能槽位：五个功能都回到「跟随全局默认」。 */
export const CLEAR_SLOTS: Partial<Settings> = {
  chatProvider: "",
  chatModel: "",
  articleProvider: "",
  articleModel: "",
  guideProvider: "",
  guideModel: "",
  chaptersProvider: "",
  chaptersModel: "",
  translateProvider: "",
  translateModel: "",
};

/** 某个功能被单独指定过（含谷歌翻译），全局默认就不再「管全部」。 */
export function hasSlotOverride(s: Settings): boolean {
  return (
    s.translateMode === "google" ||
    (Object.keys(CLEAR_SLOTS) as (keyof Settings)[]).some((k) => typeof s[k] === "string" && (s[k] as string).trim())
  );
}

/* ──────────────────────────────────────────────────────────────
 * 三态：已是全局默认且管全部 / 是全局默认但有功能单独指定 / 不是默认
 * ────────────────────────────────────────────────────────────── */
export function DefaultButton({ id }: { id: string }) {
  const t = useT();
  const { settings, saveSettings } = useStore(useShallow((s) => ({ settings: s.settings, saveSettings: s.saveSettings })));
  const override = hasSlotOverride(settings);
  const isDef = defaultProviderId(settings) === id;
  const setAll = () =>
    void saveSettings({
      defaultProvider: id,
      defaultModel: "",
      modelChosen: true,
      ...CLEAR_SLOTS,
      ...(settings.translateMode === "google" ? { translateMode: "auto" as const } : {}),
    });
  const hint = t("将全局默认以及问答、精读、导读、章节和字幕翻译都统一切换为这个模型");
  if (isDef && !override) {
    return (
      <p className="default-on small">
        <Check size={13} /> {t("当前全局默认模型")}
      </p>
    );
  }
  if (isDef) {
    return (
      <div className="default-split">
        <p className="default-on small">
          <Check size={13} /> {t("当前全局默认（部分功能已单独指定）")}
        </p>
        <Tooltip label={hint}>
          <button type="button" className="btn ghost sm" onClick={setAll}>
            {t("设为全部默认")}
          </button>
        </Tooltip>
      </div>
    );
  }
  return (
    <Tooltip label={hint} disabled={!override}>
      <button type="button" className="btn primary sm" onClick={setAll}>
        {t("设为全局默认")}
      </button>
    </Tooltip>
  );
}

/**
 * Key 输入。带 shared（后端会回落的共用账号）时，自己没填但共用账号已有 Key，
 * 就显示「正在用 XX 的 Key」而不是空输入框；点「单独设置」才露出输入。
 */
export function KeyField({
  account,
  placeholder,
  shared,
}: {
  account: string;
  placeholder?: string;
  shared?: { accounts: string[]; name: string };
}) {
  const t = useT();
  const [key, setKey] = useState("");
  const [has, setHas] = useState(false);
  const [hasShared, setHasShared] = useState(false);
  const [own, setOwn] = useState(false);
  const sharedSig = shared?.accounts.join(",") ?? "";
  // biome-ignore lint/correctness/useExhaustiveDependencies: 以账号签名为准重读
  useEffect(() => {
    setKey("");
    setOwn(false);
    setHasShared(false);
    void api.hasApiKey(account).then(setHas);
    if (shared?.accounts.length)
      void Promise.all(shared.accounts.map((a) => api.hasApiKey(a).catch(() => false))).then((r) => setHasShared(r.some(Boolean)));
  }, [account, sharedSig]);
  if (shared && hasShared && !has && !own) {
    return (
      <div className="key-row key-saved">
        <span className="key-state">
          <Check size={14} />
          <span>{t("使用「AI」里的 {name} Key", { name: t(shared.name) })}</span>
        </span>
        <button type="button" className="btn sm" onClick={() => setOwn(true)}>
          {t("单独设置")}
        </button>
      </div>
    );
  }
  return (
    <KeyRow
      key={account}
      has={has}
      value={key}
      onValue={setKey}
      placeholder={placeholder}
      onCancel={
        own
          ? () => {
              setKey("");
              setOwn(false);
            }
          : undefined
      }
      onSave={async () => {
        await api.setApiKey(account, key);
        setHas(!!key.trim());
        setKey("");
      }}
      onDelete={async () => {
        await api.setApiKey(account, "");
        setHas(false);
      }}
    />
  );
}

/** 已存的 Key 显示为「已保存 ••••」浅绿条，而不是空输入框；「更换」才重新打开输入。 */
export function KeyRow({
  has,
  value,
  onValue,
  onSave,
  onDelete,
  onCancel,
  placeholder,
}: {
  has: boolean;
  value: string;
  onValue: (v: string) => void;
  onSave: () => Promise<void>;
  onDelete: () => Promise<void>;
  onCancel?: () => void;
  placeholder?: string;
}) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  // 点「更换」后把光标送进输入框
  useEffect(() => {
    if (editing) input.current?.focus();
  }, [editing]);
  if (has && !editing) {
    return (
      <div className="key-row key-saved" title={t("已保存在本机（正式签名版用钥匙串；开发/未签名用本机文件）")}>
        <span className="key-state">
          <Check size={14} />
          <span>{t("已保存")}</span>
          <span className="key-dots" aria-hidden>
            ••••••••
          </span>
        </span>
        <button type="button" className="btn sm" onClick={() => setEditing(true)}>
          {t("更换")}
        </button>
        <button type="button" className="icon-btn" title={t("删除 Key")} aria-label={t("删除 Key")} onClick={() => void onDelete()}>
          <Trash2 size={14} />
        </button>
      </div>
    );
  }
  return (
    <div className="key-row">
      <input
        {...NO_AUTO}
        ref={input}
        type="password"
        value={value}
        onChange={(e) => onValue(e.target.value)}
        placeholder={placeholder ?? t("粘贴 API Key")}
      />
      <button type="button" className="btn sm" onClick={() => void onSave().then(() => setEditing(false))} disabled={!value.trim()}>
        {t("保存")}
      </button>
      {(has || onCancel) && (
        <button
          type="button"
          className="btn ghost sm"
          onClick={() => {
            onValue("");
            setEditing(false);
            onCancel?.();
          }}
        >
          {t("取消")}
        </button>
      )}
    </div>
  );
}
