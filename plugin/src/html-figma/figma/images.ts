import { getImageFills } from "../utils";
import { retryTransient } from "../../main/retry";

export async function processImages(layer: RectangleNode | TextNode) {
  const images = getImageFills(layer);
  return (
    images &&
    Promise.all(
      images.map(async (image: any) => {
        if (image && image.intArr) {
          const bytes = new Uint8Array(image.intArr);
          image.imageHash = (await retryTransient(() => figma.createImage(bytes))).value.hash;
          delete image.intArr;
        }
      })
    )
  );
}
