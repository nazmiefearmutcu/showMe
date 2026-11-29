/**
 * Home-grid recent tiles built on the local stores that already exist:
 * the NOTE store (latest notes, favourites first) and the FILES managed store
 * (newest files). Each row jumps to its pane. Missing data is stated, never
 * filled in, and every tile names its source and as-of time.
 */
import { useEffect, useMemo } from "react";
import { Empty } from "@/design-system";
import { formatBytes } from "@/functions/notesfiles/files-model";
import type { NoteRow } from "@/functions/notesfiles/notes-model";
import { navigate } from "@/lib/router";
import { useFunction } from "@/lib/useFunction";
import { useHomeRefreshEpoch } from "../home-refresh";
import { TileFooter, asOfLabel } from "./TileParts";
import {
  recentFiles,
  recentNotes,
  RECENT_FILES_LIMIT,
  RECENT_NOTES_LIMIT,
  timestampMs,
  type ManagedFileRow,
} from "./recent-model";

interface NotesPayload {
  status?: string;
  reason?: string;
  rows?: NoteRow[];
  as_of?: string | null;
  totals?: { total?: number; active?: number; favourites?: number; archived?: number };
}

interface FilesPayload {
  status?: string;
  reason?: string;
  rows?: ManagedFileRow[];
  as_of?: string | null;
  total_files?: number;
}

/** Date and UTC time of an ISO stamp, or a dash when it is missing or invalid. */
export function stampLabel(iso: string | null | undefined): string {
  const ms = timestampMs(iso ?? null);
  if (ms === null) return "—";
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

const EMPTY_NOTES: NotesPayload = {};
const EMPTY_FILES: FilesPayload = {};
const NOTES_PARAMS = { action: "list", view: "active", sort: "updated" } as const;
const FILES_PARAMS = { action: "list" } as const;

/** Opens the Notes pane (a function pane, with its own store and editor). */
export function openNotesPane(): void {
  navigate("/fn/NOTE");
}

/** Opens the File Manager pane. */
export function openFilesPane(): void {
  navigate("/fn/FILES");
}

export function NotesRecentTile() {
  const epoch = useHomeRefreshEpoch();
  const { state, data, error, refetch } = useFunction<NotesPayload>({
    code: "NOTE",
    params: NOTES_PARAMS,
  });
  useEffect(() => {
    if (epoch === 0) return;
    refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- epoch is the trigger
  }, [epoch]);

  const payload: NotesPayload = data?.data ?? EMPTY_NOTES;
  const rows = useMemo(() => recentNotes(payload.rows, RECENT_NOTES_LIMIT), [payload.rows]);
  const asOfMs = timestampMs(payload.as_of ?? null);
  const unreadable = payload.status === "unreadable";

  let body;
  if (state === "error") {
    body = <Empty title="Notes unavailable" body={error?.message ?? "Request failed."} />;
  } else if (unreadable) {
    body = (
      <Empty
        title="Notes store unreadable"
        body={payload.reason ?? "The notes file could not be read. Nothing was changed."}
      />
    );
  } else if (state !== "ok" && state !== "refreshing") {
    // A refresh keeps the rows on screen; only the first load shows this line.
    body = <p className="wgt__empty">Loading notes</p>;
  } else if (rows.length === 0) {
    body =
      (payload.totals?.total ?? 0) > 0 ? (
        <Empty
          title="All notes are archived"
          body="Unarchive a note in Notes to list it here."
        />
      ) : (
        <Empty
          title="No notes yet"
          body="Create a note in Notes. Favourites are listed first."
        />
      );
  } else {
    body = (
      <ul className="wgt__list" aria-label="Recent notes">
        {rows.map((n) => (
          <li key={n.id} className="wgt__row">
            <button
              type="button"
              className="wgt__link"
              onClick={openNotesPane}
              title={`Open Notes: ${n.title}`}
            >
              {n.favourite ? (
                <span className="wgt__pill" aria-label="Favourite">
                  Fav
                </span>
              ) : null}{" "}
              {n.title || "Untitled note"}
            </button>
            <span className="wgt__muted u-tabular">
              {n.category} · {stampLabel(n.updated_at)}
            </span>
          </li>
        ))}
      </ul>
    );
  }

  const totals = payload.totals;
  return (
    <section className="wgt wgt--recent" data-testid="widget-notes-recent">
      {body}
      {unreadable ? null : (
        <button type="button" className="wgt__btn" onClick={openNotesPane}>
          Open Notes
        </button>
      )}
      <TileFooter
        source="Local notes store (this device)"
        asOf={asOfLabel(asOfMs)}
        note={totals?.total != null ? `${totals.total} notes in total` : undefined}
      />
    </section>
  );
}

export function RecentFilesTile() {
  const epoch = useHomeRefreshEpoch();
  const { state, data, error, refetch } = useFunction<FilesPayload>({
    code: "FILES",
    params: FILES_PARAMS,
  });
  useEffect(() => {
    if (epoch === 0) return;
    refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- epoch is the trigger
  }, [epoch]);

  const payload: FilesPayload = data?.data ?? EMPTY_FILES;
  const rows = useMemo(() => recentFiles(payload.rows, RECENT_FILES_LIMIT), [payload.rows]);
  const asOfMs = timestampMs(payload.as_of ?? null);
  const total = payload.total_files ?? payload.rows?.length ?? 0;

  let body;
  if (state === "error") {
    body = <Empty title="Files unavailable" body={error?.message ?? "Request failed."} />;
  } else if (payload.status === "write_error" || payload.status === "unreadable") {
    body = (
      <Empty
        title="File store unavailable"
        body={payload.reason ?? "The file store could not be read."}
      />
    );
  } else if (state !== "ok" && state !== "refreshing") {
    body = <p className="wgt__empty">Loading files</p>;
  } else if (rows.length === 0) {
    body = (
      <Empty
        title="No files yet"
        body="Upload or save a file in Files and it appears here."
      />
    );
  } else {
    body = (
      <table className="wgt__table" aria-label="Recent files">
        <thead>
          <tr>
            <th scope="col">File</th>
            <th scope="col" className="wgt__num">
              Size
            </th>
            <th scope="col" className="wgt__num">
              Modified
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((f) => (
            <tr key={f.name}>
              <td className="wgt__cell-text">
                <button
                  type="button"
                  className="wgt__link"
                  onClick={openFilesPane}
                  title={`Open Files: ${f.name}`}
                >
                  {f.name}
                </button>
              </td>
              <td className="wgt__num u-tabular">{formatBytes(f.size_bytes)}</td>
              <td className="wgt__num u-tabular">{stampLabel(f.modified)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }

  return (
    <section className="wgt wgt--recent" data-testid="widget-recent-files">
      {body}
      <TileFooter
        source="Managed file store (app data folder)"
        asOf={asOfLabel(asOfMs)}
        note={
          total > rows.length && rows.length > 0
            ? `Newest ${rows.length} of ${total}`
            : undefined
        }
      />
    </section>
  );
}
