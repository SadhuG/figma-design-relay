import { getImageFills } from "../utils";
import { retryTransient } from "../../main/retry";

export interface RetryTally {
  imageRetries: number;
}

export async function processImages(
  layer: RectangleNode | TextNode,
  tally?: RetryTally,
  retryOpts?: Parameters<typeof retryTransient>[1]
) {
  const images = getImageFills(layer);
  return (
    images &&
    Promise.all(
      images.map(async (image: any) => {
        if (image && image.intArr) {
          const bytes = new Uint8Array(image.intArr);
          const { value, retries } = await retryTransient(
            () => figma.createImage(bytes),
            retryOpts
          );
          if (tally) tally.imageRetries += retries;
          image.imageHash = value.hash;
          delete image.intArr;
        }
      })
    )
  );
}
