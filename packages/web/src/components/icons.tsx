import type { CSSProperties } from "react";
import type { IconComponent } from "reicon-react/createIcon";
import AlertCircleG from "reicon-react/icons/AlertCircle";
import AlertTriangleG from "reicon-react/icons/AlertTriangle";
import ArchiveG from "reicon-react/icons/Archive";
import ArchiveUpG from "reicon-react/icons/ArchiveUp";
import ArrowDownG from "reicon-react/icons/ArrowDown";
import ArrowUpG from "reicon-react/icons/ArrowUp";
import ArrowUpRightG from "reicon-react/icons/ArrowUpRight";
import AtSignG from "reicon-react/icons/AtSign";
import BulbG from "reicon-react/icons/Bulb";
import CheckG from "reicon-react/icons/Check";
import CheckCircleG from "reicon-react/icons/CheckCircle";
import ChevronDownG from "reicon-react/icons/ChevronDown";
import ChevronRightG from "reicon-react/icons/ChevronRight";
import ChevronUpG from "reicon-react/icons/ChevronUp";
import ClipboardCheckG from "reicon-react/icons/ClipboardCheck";
import CloudDownloadG from "reicon-react/icons/CloudDownload";
import CopyG from "reicon-react/icons/Copy";
import DownloadG from "reicon-react/icons/Download";
import EarthG from "reicon-react/icons/Earth";
import EditG from "reicon-react/icons/Edit";
import EyeG from "reicon-react/icons/Eye";
import EyeOffG from "reicon-react/icons/EyeOff";
import FileG from "reicon-react/icons/File";
import FileTextG from "reicon-react/icons/FileText";
import FlashG from "reicon-react/icons/Flash";
import FolderG from "reicon-react/icons/Folder";
import FolderAddG from "reicon-react/icons/FolderAdd";
import HelpCircleG from "reicon-react/icons/HelpCircle";
import ImageG from "reicon-react/icons/Image";
import InfoCircleG from "reicon-react/icons/InfoCircle";
import KeyG from "reicon-react/icons/Key";
import LayersG from "reicon-react/icons/Layers";
import ListUpG from "reicon-react/icons/ListUp";
import LoaderG from "reicon-react/icons/Loader";
import MapPointG from "reicon-react/icons/MapPoint";
import MaximizeG from "reicon-react/icons/Maximize";
import MoreHG from "reicon-react/icons/MoreH";
import PaperclipG from "reicon-react/icons/Paperclip";
import PlusG from "reicon-react/icons/Plus";
import RefreshG from "reicon-react/icons/Refresh";
import SearchG from "reicon-react/icons/Search";
import SettingG from "reicon-react/icons/Setting";
import ShieldG from "reicon-react/icons/Shield";
import ShieldAlertG from "reicon-react/icons/ShieldAlert";
import ShieldOffG from "reicon-react/icons/ShieldOff";
import SidebarLeftG from "reicon-react/icons/SidebarLeft";
import SidebarRightG from "reicon-react/icons/SidebarRight";
import StopG from "reicon-react/icons/Stop";
import TrashG from "reicon-react/icons/Trash";
import UploadG from "reicon-react/icons/Upload";
import WifiOffG from "reicon-react/icons/WifiOff";
import XG from "reicon-react/icons/X";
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
      className={cn("inline-flex shrink-0 items-center justify-center leading-none", className, "size-6")}
    >
      <Glyph size={18} strokeWidth={1.5} />
    </span>
  );
  Framed.displayName = name;
  return Framed;
}

export const AlertCircle = /* @__PURE__ */ frame(AlertCircleG, "AlertCircle");
export const AlertTriangle = /* @__PURE__ */ frame(AlertTriangleG, "AlertTriangle");
export const Archive = /* @__PURE__ */ frame(ArchiveG, "Archive");
export const ArchiveRestore = /* @__PURE__ */ frame(ArchiveUpG, "ArchiveRestore");
export const ArrowDown = /* @__PURE__ */ frame(ArrowDownG, "ArrowDown");
export const ArrowUp = /* @__PURE__ */ frame(ArrowUpG, "ArrowUp");
export const AtSign = /* @__PURE__ */ frame(AtSignG, "AtSign");
export const Brain = /* @__PURE__ */ frame(BulbG, "Brain");
export const Check = /* @__PURE__ */ frame(CheckG, "Check");
export const CheckCircle2 = /* @__PURE__ */ frame(CheckCircleG, "CheckCircle2");
export const ChevronDown = /* @__PURE__ */ frame(ChevronDownG, "ChevronDown");
export const ChevronRight = /* @__PURE__ */ frame(ChevronRightG, "ChevronRight");
export const ChevronUp = /* @__PURE__ */ frame(ChevronUpG, "ChevronUp");
export const ClipboardCheck = /* @__PURE__ */ frame(ClipboardCheckG, "ClipboardCheck");
export const Copy = /* @__PURE__ */ frame(CopyG, "Copy");
export const Download = /* @__PURE__ */ frame(DownloadG, "Download");
export const DownloadCloud = /* @__PURE__ */ frame(CloudDownloadG, "DownloadCloud");
export const Earth = /* @__PURE__ */ frame(EarthG, "Earth");
export const ExternalLink = /* @__PURE__ */ frame(ArrowUpRightG, "ExternalLink");
export const Eye = /* @__PURE__ */ frame(EyeG, "Eye");
export const EyeOff = /* @__PURE__ */ frame(EyeOffG, "EyeOff");
export const File = /* @__PURE__ */ frame(FileG, "File");
export const FileImage = /* @__PURE__ */ frame(ImageG, "FileImage");
export const FileText = /* @__PURE__ */ frame(FileTextG, "FileText");
export const Folder = /* @__PURE__ */ frame(FolderG, "Folder");
export const FolderPlus = /* @__PURE__ */ frame(FolderAddG, "FolderPlus");
export const HelpCircle = /* @__PURE__ */ frame(HelpCircleG, "HelpCircle");
export const Info = /* @__PURE__ */ frame(InfoCircleG, "Info");
export const KeyRound = /* @__PURE__ */ frame(KeyG, "KeyRound");
export const Layers = /* @__PURE__ */ frame(LayersG, "Layers");
export const ListPlus = /* @__PURE__ */ frame(ListUpG, "ListPlus");
export const Loader2 = /* @__PURE__ */ frame(LoaderG, "Loader2");
export const MapPin = /* @__PURE__ */ frame(MapPointG, "MapPin");
export const Maximize2 = /* @__PURE__ */ frame(MaximizeG, "Maximize2");
export const MoreHorizontal = /* @__PURE__ */ frame(MoreHG, "MoreHorizontal");
export const PanelLeftClose = /* @__PURE__ */ frame(SidebarLeftG, "PanelLeftClose");
export const PanelLeftOpen = /* @__PURE__ */ frame(SidebarLeftG, "PanelLeftOpen");
export const PanelRightClose = /* @__PURE__ */ frame(SidebarRightG, "PanelRightClose");
export const PanelRightOpen = /* @__PURE__ */ frame(SidebarRightG, "PanelRightOpen");
export const Paperclip = /* @__PURE__ */ frame(PaperclipG, "Paperclip");
export const Pencil = /* @__PURE__ */ frame(EditG, "Pencil");
export const Plus = /* @__PURE__ */ frame(PlusG, "Plus");
export const RefreshCw = /* @__PURE__ */ frame(RefreshG, "RefreshCw");
export const Search = /* @__PURE__ */ frame(SearchG, "Search");
export const Settings = /* @__PURE__ */ frame(SettingG, "Settings");
export const Shield = /* @__PURE__ */ frame(ShieldG, "Shield");
export const ShieldAlert = /* @__PURE__ */ frame(ShieldAlertG, "ShieldAlert");
export const ShieldOff = /* @__PURE__ */ frame(ShieldOffG, "ShieldOff");
export const Square = /* @__PURE__ */ frame(StopG, "Square");
export const Trash2 = /* @__PURE__ */ frame(TrashG, "Trash2");
export const Upload = /* @__PURE__ */ frame(UploadG, "Upload");
export const WifiOff = /* @__PURE__ */ frame(WifiOffG, "WifiOff");
export const X = /* @__PURE__ */ frame(XG, "X");
export const Zap = /* @__PURE__ */ frame(FlashG, "Zap");
