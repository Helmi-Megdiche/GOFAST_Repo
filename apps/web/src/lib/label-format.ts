import { LABEL_FORMATS, type LabelFormat } from "@/lib/data/labels";
import { readJson, writeJson } from "@/lib/storage";

/**
 * PRO-06: the label format, remembered on this device and not on the account: a label printer is
 * attached to a computer. Missing, broken, unreadable or unknown all mean A6.
 */
export const LABEL_FORMAT_KEY = "fg.labelFormat.v1";

export function readLabelFormat(): LabelFormat {
  const value = readJson(LABEL_FORMAT_KEY);
  return LABEL_FORMATS.find((format) => format === value) ?? "a6";
}

export function writeLabelFormat(format: LabelFormat): void {
  writeJson(LABEL_FORMAT_KEY, format);
}
