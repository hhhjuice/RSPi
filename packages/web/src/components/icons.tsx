/**
 * 全局图标出口：统一使用 Reicon，图标本体 18px、线宽 1.5，置于 24×24 透明外框。
 * 业务代码只从这里导入图标，禁止直接引用图标库。
 * 外框尺寸由本模块强制为 24px（传入的 h-/w-/size- 类会被覆盖），颜色继承 currentColor。
 */
import type { IconComponent } from "reicon-react/createIcon";
import AlertCircleGlyph from "reicon-react/icons/AlertCircle";
import AlertTriangleGlyph from "reicon-react/icons/AlertTriangle";
import ArchiveGlyph from "reicon-react/icons/Archive";
import ArchiveUpGlyph from "reicon-react/icons/ArchiveUp";
import ArrowDownGlyph from "reicon-react/icons/ArrowDown";
import ArrowUpGlyph from "reicon-react/icons/ArrowUp";
import ArrowUpRightGlyph from "reicon-react/icons/ArrowUpRight";
import AtSignGlyph from "reicon-react/icons/AtSign";
import BookOpenGlyph from "reicon-react/icons/BookOpen";
import BulbGlyph from "reicon-react/icons/Bulb";
import CheckGlyph from "reicon-react/icons/Check";
import CheckCircleGlyph from "reicon-react/icons/CheckCircle";
import ChevronDownGlyph from "reicon-react/icons/ChevronDown";
import ChevronRightGlyph from "reicon-react/icons/ChevronRight";
import ChevronUpGlyph from "reicon-react/icons/ChevronUp";
import ClipboardCheckGlyph from "reicon-react/icons/ClipboardCheck";
import ClipboardListGlyph from "reicon-react/icons/ClipboardList";
import CloudDownloadGlyph from "reicon-react/icons/CloudDownload";
import CodeGlyph from "reicon-react/icons/Code";
import CompassGlyph from "reicon-react/icons/Compass";
import CopyGlyph from "reicon-react/icons/Copy";
import DatabaseGlyph from "reicon-react/icons/Database";
import DownloadGlyph from "reicon-react/icons/Download";
import EarthGlyph from "reicon-react/icons/Earth";
import EditGlyph from "reicon-react/icons/Edit";
import EyeGlyph from "reicon-react/icons/Eye";
import EyeOffGlyph from "reicon-react/icons/EyeOff";
import FileGlyph from "reicon-react/icons/File";
import FileTextGlyph from "reicon-react/icons/FileText";
import FlashGlyph from "reicon-react/icons/Flash";
import FolderGlyph from "reicon-react/icons/Folder";
import FolderAddGlyph from "reicon-react/icons/FolderAdd";
import GlobeGlyph from "reicon-react/icons/Globe";
import HelpCircleGlyph from "reicon-react/icons/HelpCircle";
import HierarchyGlyph from "reicon-react/icons/Hierarchy";
import ImageGlyph from "reicon-react/icons/Image";
import ImagePlusGlyph from "reicon-react/icons/ImagePlus";
import InfoCircleGlyph from "reicon-react/icons/InfoCircle";
import KeyGlyph from "reicon-react/icons/Key";
import LayersGlyph from "reicon-react/icons/Layers";
import ListUpGlyph from "reicon-react/icons/ListUp";
import LoaderGlyph from "reicon-react/icons/Loader";
import MapGlyph from "reicon-react/icons/Map";
import MapPointGlyph from "reicon-react/icons/MapPoint";
import MaximizeGlyph from "reicon-react/icons/Maximize";
import MinimizeGlyph from "reicon-react/icons/Minimize";
import MoreHGlyph from "reicon-react/icons/MoreH";
import PaperclipGlyph from "reicon-react/icons/Paperclip";
import PlugGlyph from "reicon-react/icons/Plug";
import PlusGlyph from "reicon-react/icons/Plus";
import RefreshGlyph from "reicon-react/icons/Refresh";
import SatelliteGlyph from "reicon-react/icons/Satellite";
import SearchGlyph from "reicon-react/icons/Search";
import SettingGlyph from "reicon-react/icons/Setting";
import ShieldGlyph from "reicon-react/icons/Shield";
import ShieldAlertGlyph from "reicon-react/icons/ShieldAlert";
import ShieldCheckGlyph from "reicon-react/icons/ShieldCheck";
import ShieldOffGlyph from "reicon-react/icons/ShieldOff";
import SidebarLeftGlyph from "reicon-react/icons/SidebarLeft";
import SidebarRightGlyph from "reicon-react/icons/SidebarRight";
import SlidersGlyph from "reicon-react/icons/Sliders";
import SparklesGlyph from "reicon-react/icons/Sparkles";
import StopGlyph from "reicon-react/icons/Stop";
import TerminalSquareGlyph from "reicon-react/icons/TerminalSquare";
import TrashGlyph from "reicon-react/icons/Trash";
import UploadGlyph from "reicon-react/icons/Upload";
import WifiOffGlyph from "reicon-react/icons/WifiOff";
import XGlyph from "reicon-react/icons/X";
import type { CSSProperties } from "react";
import { cn } from "@/lib/utils";

export interface IconProps {
  className?: string;
  style?: CSSProperties;
  title?: string;
  "aria-label"?: string;
}

export type Icon = ((props: IconProps) => React.JSX.Element) & { displayName?: string };

function frame(Glyph: IconComponent, name: string): Icon {
  const Framed = ({ className, style, title, "aria-label": ariaLabel }: IconProps) => (
    <span
      aria-hidden={ariaLabel ? undefined : true}
      aria-label={ariaLabel}
      role={ariaLabel ? "img" : undefined}
      title={title}
      style={style}
      data-icon={name}
      className={cn(
        "inline-flex shrink-0 items-center justify-center leading-none",
        className,
        "size-6",
      )}
    >
      <Glyph size={18} strokeWidth={1.5} />
    </span>
  );
  Framed.displayName = name;
  return Framed;
}

export const AlertCircle = frame(AlertCircleGlyph, "AlertCircle");
export const AlertTriangle = frame(AlertTriangleGlyph, "AlertTriangle");
export const Archive = frame(ArchiveGlyph, "Archive");
export const ArchiveRestore = frame(ArchiveUpGlyph, "ArchiveRestore");
export const ArrowDown = frame(ArrowDownGlyph, "ArrowDown");
export const ArrowUp = frame(ArrowUpGlyph, "ArrowUp");
export const AtSign = frame(AtSignGlyph, "AtSign");
export const BookOpen = frame(BookOpenGlyph, "BookOpen");
export const Brain = frame(BulbGlyph, "Brain");
export const Check = frame(CheckGlyph, "Check");
export const CheckCircle2 = frame(CheckCircleGlyph, "CheckCircle2");
export const ChevronDown = frame(ChevronDownGlyph, "ChevronDown");
export const ChevronRight = frame(ChevronRightGlyph, "ChevronRight");
export const ChevronUp = frame(ChevronUpGlyph, "ChevronUp");
export const ClipboardCheck = frame(ClipboardCheckGlyph, "ClipboardCheck");
export const ClipboardList = frame(ClipboardListGlyph, "ClipboardList");
export const Code2 = frame(CodeGlyph, "Code2");
export const Compass = frame(CompassGlyph, "Compass");
export const Copy = frame(CopyGlyph, "Copy");
export const Database = frame(DatabaseGlyph, "Database");
export const Download = frame(DownloadGlyph, "Download");
export const DownloadCloud = frame(CloudDownloadGlyph, "DownloadCloud");
export const Earth = frame(EarthGlyph, "Earth");
export const ExternalLink = frame(ArrowUpRightGlyph, "ExternalLink");
export const Eye = frame(EyeGlyph, "Eye");
export const EyeOff = frame(EyeOffGlyph, "EyeOff");
export const File = frame(FileGlyph, "File");
export const FileImage = frame(ImageGlyph, "FileImage");
export const FileText = frame(FileTextGlyph, "FileText");
export const Folder = frame(FolderGlyph, "Folder");
export const FolderPlus = frame(FolderAddGlyph, "FolderPlus");
export const FolderTree = frame(FolderGlyph, "FolderTree");
export const GitBranch = frame(HierarchyGlyph, "GitBranch");
export const Globe = frame(GlobeGlyph, "Globe");
export const HelpCircle = frame(HelpCircleGlyph, "HelpCircle");
export const ImagePlus = frame(ImagePlusGlyph, "ImagePlus");
export const Info = frame(InfoCircleGlyph, "Info");
export const KeyRound = frame(KeyGlyph, "KeyRound");
export const Layers = frame(LayersGlyph, "Layers");
export const ListPlus = frame(ListUpGlyph, "ListPlus");
export const Loader2 = frame(LoaderGlyph, "Loader2");
export const MapIcon = frame(MapGlyph, "Map");
export const MapPin = frame(MapPointGlyph, "MapPin");
export const Maximize2 = frame(MaximizeGlyph, "Maximize2");
export const Minimize2 = frame(MinimizeGlyph, "Minimize2");
export const MoreHorizontal = frame(MoreHGlyph, "MoreHorizontal");
export const PanelLeftClose = frame(SidebarLeftGlyph, "PanelLeftClose");
export const PanelLeftOpen = frame(SidebarLeftGlyph, "PanelLeftOpen");
export const PanelRightClose = frame(SidebarRightGlyph, "PanelRightClose");
export const PanelRightOpen = frame(SidebarRightGlyph, "PanelRightOpen");
export const Paperclip = frame(PaperclipGlyph, "Paperclip");
export const Pencil = frame(EditGlyph, "Pencil");
export const Plug = frame(PlugGlyph, "Plug");
export const Plus = frame(PlusGlyph, "Plus");
export const RefreshCw = frame(RefreshGlyph, "RefreshCw");
export const Satellite = frame(SatelliteGlyph, "Satellite");
export const Search = frame(SearchGlyph, "Search");
export const Settings = frame(SettingGlyph, "Settings");
export const Settings2 = frame(SlidersGlyph, "Settings2");
export const Shield = frame(ShieldGlyph, "Shield");
export const ShieldAlert = frame(ShieldAlertGlyph, "ShieldAlert");
export const ShieldCheck = frame(ShieldCheckGlyph, "ShieldCheck");
export const ShieldOff = frame(ShieldOffGlyph, "ShieldOff");
export const SlidersHorizontal = frame(SlidersGlyph, "SlidersHorizontal");
export const Sparkles = frame(SparklesGlyph, "Sparkles");
export const Square = frame(StopGlyph, "Square");
export const Terminal = frame(TerminalSquareGlyph, "Terminal");
export const Trash2 = frame(TrashGlyph, "Trash2");
export const Upload = frame(UploadGlyph, "Upload");
export const WifiOff = frame(WifiOffGlyph, "WifiOff");
export const Wrench = frame(CodeGlyph, "Wrench");
export const X = frame(XGlyph, "X");
export const Zap = frame(FlashGlyph, "Zap");
