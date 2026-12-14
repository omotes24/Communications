import { hudRegions, type HudFrame } from "@/lib/glasses/hud-view";
import {
  HUD_FULL_WIDTH_PX,
  HUD_HEIGHT,
  HUD_LINE_HEIGHT,
  HUD_WIDTH,
} from "@/lib/glasses/hud-text";

const cqw = (px: number) => `${((px / HUD_WIDTH) * 100).toFixed(4)}cqw`;
const brightness = ["0.2", "0.4", "0.6", "0.8", "1"];

/**
 * グラスに出ている内容をスマホ側で確認するための写し。
 * 576x288 の領域を幅に合わせて縮め、3 つのテキスト領域を同じ位置に置く。
 * フォントは実機と違うので、1 行の文字数は目安。
 */
export function HudPreview({ frame }: { frame: HudFrame }) {
  return (
    <div
      className="w-full overflow-hidden rounded-2xl bg-black ring-1 ring-black/10"
      style={{ containerType: "inline-size" }}
      aria-label="グラスの表示"
    >
      <div
        className="relative w-full"
        style={{ aspectRatio: `${HUD_WIDTH} / ${HUD_HEIGHT}` }}
      >
        {(["status", "body", "footer"] as const).map((key) => {
          const region = hudRegions[key];
          return (
            <pre
              key={key}
              className="absolute m-0 overflow-hidden whitespace-pre font-sans text-[#39ff8f]"
              style={{
                left: cqw(region.xPosition),
                top: cqw(region.yPosition),
                width: cqw(region.width),
                height: cqw(region.height),
                padding: cqw(region.paddingLength),
                fontSize: cqw(HUD_FULL_WIDTH_PX),
                lineHeight: cqw(HUD_LINE_HEIGHT),
                opacity: brightness[region.textColor],
              }}
            >
              {frame[key]}
            </pre>
          );
        })}
      </div>
    </div>
  );
}
