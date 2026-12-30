import React, { useCallback, useEffect, useState } from 'react';
import { Check, Search } from 'lucide-react';
import type {
  AppSettings,
  HistoryEntry,
  ModelStatus,
  OmarchyEnvironment,
  UsageStats,
} from '@shared/types';

interface HomePageProps {
  stats: UsageStats;
  settings: AppSettings;
  modelStatus?: ModelStatus | null;
  omarchyEnv: OmarchyEnvironment | null;
  onStatsChanged: () => void;
}

function formatTimeSaved(minutes: number): string {
  if (!minutes || minutes < 1) return '0m';
  const rounded = Math.round(minutes);
  if (rounded < 60) return `${rounded}m`;
  const hrs = Math.floor(rounded / 60);
  const mins = rounded % 60;
  return mins > 0 ? `${hrs}h ${mins}m` : `${hrs}h`;
}

function formatMarginTime(iso: string): { primary: string; secondary?: string } {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return { primary: iso };
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const timeStr = date.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  if (sameDay) return { primary: timeStr };
  const dayStr = date.toLocaleDateString([], { month: 'short', day: 'numeric' });
  return { primary: timeStr, secondary: dayStr };
}

function formatDeviceShortName(status?: ModelStatus | null): string {
  if (!status) return '';
  const raw = status.activeDeviceName || status.activeDeviceId || '';
  const rtxMatch = raw.match(/(RTX\s*\d{4}(?:\s*Ti|\s*SUPER)?)/i);
  if (rtxMatch) return rtxMatch[1].toUpperCase();
  if (raw.length > 16) return `${raw.slice(0, 15)}…`;
  return raw;
}

const EDGE_PUNCTUATION_RE = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const HAS_ALNUM_RE = /[\p{L}\p{N}]/u;
const MAX_FIX_WORDS = 3;

function tokenizeWords(text: string): string[] {
  const tokens: string[] = [];
  for (const part of text.trim().split(/\s+/)) {
    if (!part) continue;
    const stripped = part.replace(EDGE_PUNCTUATION_RE, '');
    if (stripped && HAS_ALNUM_RE.test(stripped)) tokens.push(stripped);
  }
  return tokens;
}

function extractWordCorrections(
  originalText: string,
  editedText: string,
): Array<{ phrase: string; replacement: string }> {
  const a = tokenizeWords(originalText);
  const b = tokenizeWords(editedText);
  const m = a.length;
  const n = b.length;
  if (m === 0 || n === 0 || m * n > 2_000_000) return [];

  const stride = n + 1;
  const dp = new Uint16Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i--) {
    const row = i * stride;
    const nextRow = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[row + j] = dp[nextRow + j + 1] + 1;
      } else {
        dp[row + j] = dp[nextRow + j] >= dp[row + j + 1] ? dp[nextRow + j] : dp[row + j + 1];
      }
    }
  }

  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  pairs.push([m, n]);

  const diffs: Array<{ phrase: string; replacement: string }> = [];
  let prevA = -1;
  let prevB = -1;
  for (const [curA, curB] of pairs) {
    const aLen = curA - prevA - 1;
    const bLen = curB - prevB - 1;
    if (aLen >= 1 && aLen <= MAX_FIX_WORDS && bLen >= 1 && bLen <= MAX_FIX_WORDS) {
      const phrase = a.slice(prevA + 1, curA).join(' ');
      const replacement = b.slice(prevB + 1, curB).join(' ');
      if (phrase && replacement && phrase !== replacement) {
        diffs.push({ phrase, replacement });
      }
    }
    prevA = curA;
    prevB = curB;
  }
  return diffs;
}

export const HomePage: React.FC<HomePageProps> = ({
  stats,
  settings,
  modelStatus,
  omarchyEnv,
  onStatsChanged,
}) => {
  const [entries, setEntries] = useState<HistoryEntry[]>([]);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [expandedRawIds, setExpandedRawIds] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [quickFixEntryId, setQuickFixEntryId] = useState<string | null>(null);
  const [quickFixOriginal, setQuickFixOriginal] = useState('');
  const [quickFixText, setQuickFixText] = useState('');
  const [quickFixSaving, setQuickFixSaving] = useState(false);
  const [quickFixSaved, setQuickFixSaved] = useState<{ id: string; label: string } | null>(null);
  const [quickFixHint, setQuickFixHint] = useState<string | null>(null);

  const loadHistory = useCallback(async (query: string) => {
    try {
      const rows = await window.sotoHub?.listHistory({
        search: query.trim() || undefined,
        limit: 150,
      });
      if (Array.isArray(rows)) setEntries(rows);
    } catch {
      // Ignore transient errors
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadHistory(search);
    }, 100);
    return () => window.clearTimeout(timer);
  }, [loadHistory, search]);

  useEffect(() => {
    const unsub = window.sotoHub?.onHistoryAdded((added) => {
      if (!added) return;
      if (search.trim()) {
        void loadHistory(search);
      } else {
        setEntries((prev) => [added, ...prev.filter((e) => e.id !== added.id)]);
      }
    });
    return () => unsub?.();
  }, [loadHistory, search]);

  const handleCopy = async (id: string) => {
    try {
      await window.sotoHub?.copyHistoryEntry(id);
      setCopiedId(id);
      window.setTimeout(() => {
        setCopiedId((cur) => (cur === id ? null : cur));
      }, 1500);
    } catch {}
  };

  const handleRepaste = async (id: string) => {
    try {
      await window.sotoHub?.pasteHistoryEntry(id);
    } catch {}
  };

  const handleDelete = async (id: string) => {
    setEntries((prev) => prev.filter((e) => e.id !== id));
    try {
      await window.sotoHub?.deleteHistory(id);
      onStatsChanged();
    } catch {
      void loadHistory(search);
    }
  };

  const handleClearAll = async () => {
    setEntries([]);
    setConfirmClear(false);
    try {
      await window.sotoHub?.clearHistory();
      onStatsChanged();
    } catch {
      void loadHistory(search);
    }
  };

  const closeQuickFix = () => {
    setQuickFixEntryId(null);
    setQuickFixOriginal('');
    setQuickFixText('');
    setQuickFixHint(null);
  };

  const openQuickFix = (entry: HistoryEntry) => {
    if (quickFixEntryId === entry.id) {
      closeQuickFix();
      return;
    }
    const baseText = entry.pastedText || entry.formattedText || entry.asrText;
    setQuickFixEntryId(entry.id);
    setQuickFixOriginal(baseText);
    setQuickFixText(baseText);
    setQuickFixHint(null);
  };

  const handleQuickFixSubmit = async (e: React.FormEvent, entryId: string) => {
    e.preventDefault();
    const diffs = extractWordCorrections(quickFixOriginal, quickFixText);
    if (diffs.length === 0) {
      setQuickFixHint('Edit 1–3 words above to save a dictionary rule.');
      return;
    }

    setQuickFixSaving(true);
    setQuickFixHint(null);
    try {
      const existingList = await window.sotoHub?.listDictionary();
      for (const diff of diffs) {
        const existing = existingList?.find(
          (d) => d.phrase.trim().toLowerCase() === diff.phrase.toLowerCase(),
        );
        await window.sotoHub?.upsertDictionary({
          id: existing?.id,
          phrase: diff.phrase,
          replacement: diff.replacement,
          enabled: true,
        });
      }
      const cleanedCorrected = quickFixText.trim();
      if (cleanedCorrected) {
        await window.sotoHub?.setHistoryCorrectedText(entryId, cleanedCorrected);
      }
      const first = diffs[0];
      const label =
        diffs.length === 1
          ? `Learned "${first.phrase}" → "${first.replacement}"`
          : `Learned ${diffs.length} rules`;
      closeQuickFix();
      setQuickFixSaved({ id: entryId, label });
      window.setTimeout(() => {
        setQuickFixSaved((cur) => (cur?.id === entryId ? null : cur));
      }, 3500);
    } catch {
      setQuickFixHint('Failed to save rule to dictionary.');
    } finally {
      setQuickFixSaving(false);
    }
  };

  const isLinux = omarchyEnv?.isLinux ?? false;
  const pttHint = settings.shortcuts.pushToTalk || (isLinux ? 'RightAlt' : 'Ctrl+Win');
  const deviceShort = formatDeviceShortName(modelStatus);

  return (
    <div className="folio-home">
      {/* Braun Folio Telemetry Band */}
      <section className="folio-band" aria-label="Dictation telemetry">
        <div className="folio-band-stats">
          <span
            className={`folio-live-dot ${modelStatus?.state || 'ready'}`}
            aria-hidden="true"
          />
          <span className="folio-stat-line">
            <strong>{stats.totalWords.toLocaleString()}</strong> words
            {stats.todayWords > 0 && (
              <>
                <span className="folio-sep">·</span>
                <strong>{stats.todayWords.toLocaleString()}</strong> today
              </>
            )}
            <span className="folio-sep">·</span>
            <strong>{Math.round(stats.averageWpm || 0)}</strong> wpm
            {stats.streakDays > 0 && (
              <>
                <span className="folio-sep">·</span>
                {stats.streakDays}d
              </>
            )}
            {stats.timeSavedMinutes >= 1 && (
              <>
                <span className="folio-sep">·</span>
                {formatTimeSaved(stats.timeSavedMinutes)} saved
              </>
            )}
            {deviceShort && (
              <>
                <span className="folio-sep">·</span>
                <span className="folio-device-inline">{deviceShort}</span>
              </>
            )}
          </span>
        </div>

        <span
          className="folio-keycap"
          title={`Hold ${pttHint} to dictate · ${settings.shortcuts.handsFree} for hands-free`}
        >
          {pttHint}
        </span>
      </section>

      {/* Hairline Search & Clear Strip */}
      <div className="folio-filter-row">
        <div className="folio-search-wrap">
          <Search size={14} className="folio-search-icon" aria-hidden="true" />
          <input
            type="search"
            className="folio-search-input"
            placeholder="Filter transcripts or apps…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>

        {entries.length > 0 &&
          (confirmClear ? (
            <div className="folio-clear-confirm">
              <button
                type="button"
                className="folio-text-btn danger"
                onClick={handleClearAll}
              >
                Confirm clear
              </button>
              <button
                type="button"
                className="folio-text-btn"
                onClick={() => setConfirmClear(false)}
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="folio-text-btn"
              onClick={() => setConfirmClear(true)}
            >
              Clear
            </button>
          ))}
      </div>

      {/* 2-Column Editorial Margin Ledger */}
      {loading ? (
        <div className="folio-empty">Loading dictation log…</div>
      ) : entries.length === 0 ? (
        <div className="folio-empty">
          <p className="folio-empty-title">
            {search.trim() ? 'No matching dictations' : 'Ready to dictate'}
          </p>
          <p className="folio-empty-desc">
            {search.trim() ? (
              'Try a different word or clear your filter.'
            ) : (
              <>
                Hold <span className="kbd">{pttHint}</span>{' '}
                {isLinux ? 'on Omarchy' : 'anywhere'} to speak and release to paste, or lock
                hands-free with <span className="kbd">{settings.shortcuts.handsFree}</span>.
              </>
            )}
          </p>
        </div>
      ) : (
        <div className="folio-ledger">
          {entries.map((entry, idx) => {
            const finalText = entry.pastedText || entry.formattedText || entry.asrText;
            const isTypoFix = entry.mode === 'typo-fix';
            const isAudioFile = entry.mode === 'audio-file';
            const hasRawDiff =
              !isAudioFile &&
              entry.asrText.trim().length > 0 &&
              entry.asrText.trim() !== finalText.trim();
            const isExpanded = Boolean(expandedRawIds[entry.id]);
            const isFixing = quickFixEntryId === entry.id;
            const marginTime = formatMarginTime(entry.timestamp);
            const latencyLabel =
              (isTypoFix || isAudioFile) && entry.e2eLatencyMs < 1
                ? '<1ms'
                : `${Math.round(entry.e2eLatencyMs)}ms`;

            return (
              <article
                key={entry.id}
                className={`folio-row ${idx === 0 ? 'latest' : ''} ${isFixing ? 'editing' : ''}`}
              >
                <div className="folio-margin">
                  <span className="folio-time">{marginTime.primary}</span>
                  {marginTime.secondary && (
                    <span className="folio-date">{marginTime.secondary}</span>
                  )}
                  <span className="folio-app" title={entry.appName || 'Active window'}>
                    {entry.appName || 'Window'}
                  </span>
                </div>

                <div className="folio-body">
                  <p className="folio-prose">{finalText}</p>

                  <div className="folio-row-foot">
                    <span className="folio-row-metrics">
                      {isAudioFile
                        ? `Audio file · ${entry.durationSec.toFixed(1)}s`
                        : isTypoFix
                          ? 'Typo fix'
                          : `${entry.durationSec.toFixed(1)}s`}
                      {' · '}
                      {latencyLabel}
                      {quickFixSaved?.id === entry.id && (
                        <span className="folio-saved-note">
                          <Check size={11} />
                          {quickFixSaved.label}
                        </span>
                      )}
                    </span>

                    <div className="folio-row-acts">
                      {!isAudioFile && (
                        <button
                          type="button"
                          className="folio-act accent"
                          title="Edit 1–3 words to teach Soto a dictionary rule"
                          onClick={() => openQuickFix(entry)}
                        >
                          {isFixing ? 'close' : 'teach'}
                        </button>
                      )}

                      {hasRawDiff && (
                        <button
                          type="button"
                          className="folio-act"
                          onClick={() =>
                            setExpandedRawIds((prev) => ({
                              ...prev,
                              [entry.id]: !prev[entry.id],
                            }))
                          }
                        >
                          {isExpanded ? 'hide' : isTypoFix ? 'original' : 'raw'}
                        </button>
                      )}

                      <button
                        type="button"
                        className="folio-act"
                        onClick={() => void handleCopy(entry.id)}
                      >
                        {copiedId === entry.id ? 'copied' : 'copy'}
                      </button>

                      <button
                        type="button"
                        className="folio-act"
                        title="Re-paste to last window"
                        onClick={() => void handleRepaste(entry.id)}
                      >
                        paste
                      </button>

                      <button
                        type="button"
                        className="folio-act danger"
                        title="Delete entry"
                        onClick={() => void handleDelete(entry.id)}
                      >
                        delete
                      </button>
                    </div>
                  </div>

                  {hasRawDiff && isExpanded && (
                    <div className="raw-diff-box">
                      <strong>{isTypoFix ? 'Original typed:' : 'Raw ASR:'}</strong>{' '}
                      {entry.asrText}
                    </div>
                  )}

                  {isFixing && (
                    <form
                      className="fix-teach-box"
                      onSubmit={(e) => void handleQuickFixSubmit(e, entry.id)}
                    >
                      <input
                        type="text"
                        className="input"
                        value={quickFixText}
                        onChange={(e) => {
                          setQuickFixText(e.target.value);
                          if (quickFixHint) setQuickFixHint(null);
                        }}
                        placeholder="Edit 1–3 misheard words…"
                        autoFocus
                      />
                      <div className="fix-teach-actions">
                        <button
                          type="submit"
                          className="btn btn-primary btn-sm"
                          disabled={quickFixSaving || !quickFixText.trim()}
                        >
                          Save to Dictionary
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={closeQuickFix}
                        >
                          Cancel
                        </button>
                        {quickFixHint && <span className="chip warning">{quickFixHint}</span>}
                      </div>
                    </form>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
};
