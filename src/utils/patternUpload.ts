/**
 * 图纸 ZIP + 缩略图上传 OSS（`diagrams/` 前缀）。
 * 服务端不存像素：图纸内容全在 pattern.json 里，缩略图用于列表与详情占位。
 */
import { buildPatternZip, pixelsToCells, type ColorSystemType } from "@/utils/patternZip";
import { createPatternThumbnailBlob } from "@/utils/imageExport";
import { uploadToOss } from "@/lib/oss-upload";

export async function uploadPatternBlobs(
  pixels: number[][],
  width: number,
  height: number,
  colorSystem: ColorSystemType = "MARD"
): Promise<{ zip: { key: string; url: string }; thumbnail: { key: string; url: string } }> {
  const zipBlob = await buildPatternZip(pixelsToCells(pixels), width, height, colorSystem);
  const thumbnailBlob = await createPatternThumbnailBlob(pixels);

  const zip = await uploadToOss(
    new File([zipBlob], "pattern.zip", { type: "application/zip" }),
    "diagrams"
  );
  const thumbnail = await uploadToOss(
    new File([thumbnailBlob], "pattern-thumbnail.png", { type: "image/png" }),
    "diagrams"
  );
  return { zip, thumbnail };
}
