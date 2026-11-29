/**
 * Maps a widget kind to its body. Kinds without a finished tile return
 * undefined, so the grid shows its honest "not connected yet" placeholder.
 */
import type { ReactNode } from "react";
import "./widgets.css";
import { StatusClockTile } from "./ClockTile";
import { TickerStripTile, MoversTile, MarketPulseTile, BasketTile } from "./QuoteTiles";
import { OptionsSnapshotTile, MaxPainOiTile } from "./OptionTiles";
import { CryptoTapeTile, CryptoTickerStripTile, AiQuickAskTile } from "./FeedTiles";
import { MacroSeriesTile } from "./MacroSeriesTile";
import { CryptoTopTile } from "./CryptoTopTile";
import { PredictionStripTile } from "./PredictionTiles";
import { VideoStreamTile } from "./VideoStreamTile";
import { ScraperTile } from "./ScraperTile";
import { NotesRecentTile, RecentFilesTile } from "./RecentTiles";
import { ApprovalQueueTile, KillSwitchTile, WorkingOrdersTile } from "./TradeDeskTiles";
import { VesselSummaryTile } from "./VesselSummaryTile";

export function renderHomeWidget(kind: string): ReactNode | undefined {
  switch (kind) {
    case "crypto-ticker":
      return <CryptoTickerStripTile />;
    case "ticker-strip":
      return <TickerStripTile />;
    case "movers":
      return <MoversTile />;
    case "market-pulse":
      return <MarketPulseTile />;
    case "crypto-trade-tape":
      return <CryptoTapeTile />;
    case "options-snapshot":
      return <OptionsSnapshotTile />;
    case "max-pain-oi":
      return <MaxPainOiTile />;
    case "basket-performance":
      return <BasketTile />;
    case "crypto-top":
      return <CryptoTopTile />;
    case "macro-series":
      return <MacroSeriesTile />;
    case "ai-quick-ask":
      return <AiQuickAskTile />;
    case "status-clock":
      return <StatusClockTile />;
    case "prediction-strip":
      return <PredictionStripTile />;
    case "video-stream":
      return <VideoStreamTile />;
    case "web-scraper":
      return <ScraperTile />;
    case "approval-queue":
      return <ApprovalQueueTile />;
    case "working-orders":
      return <WorkingOrdersTile />;
    case "kill-switch":
      return <KillSwitchTile />;
    case "notes-recent":
      return <NotesRecentTile />;
    case "recent-files":
      return <RecentFilesTile />;
    case "vessel-summary":
      return <VesselSummaryTile />;
    default:
      return undefined;
  }
}
