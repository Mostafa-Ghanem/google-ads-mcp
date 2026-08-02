import { searchGoogleAds } from "../../google-ads/client";
import { AppError, validationError } from "../../google-ads/errors";
import { mutate } from "../../google-ads/mutate";
import { bytesToBase64 } from "../../crypto/aes-gcm";
import { CUSTOMER_ID_PROPERTY, limitOf, oneOf, str, strArray, type ToolDefinition } from "./shared";

export const ASSET_TYPES = ["IMAGE", "TEXT", "YOUTUBE_VIDEO"] as const;

/** Google rejects image assets above 5 MB. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;

export function assertImageSize(byteLength: number, source: string): void {
  if (byteLength === 0) throw validationError(`${source} returned an empty file.`);
  if (byteLength > MAX_IMAGE_BYTES) {
    throw validationError(
      `${source} is ${(byteLength / 1024 / 1024).toFixed(2)} MB; Google Ads image assets must stay under 5 MB.`
    );
  }
}

/** Download an image and return it as standard base64, ready for the API. */
async function fetchImageAsBase64(url: string): Promise<{ base64: string; bytes: number; contentType: string | null }> {
  if (!/^https?:\/\//i.test(url)) {
    throw validationError(`Image URL must start with http:// or https://: "${url}".`);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(url, { signal: controller.signal, redirect: "follow" });
  } catch {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: `Could not download the image at ${url}.`,
      suggestedAction: "Check that the URL is publicly reachable and returns the file directly.",
    });
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw validationError(`Downloading ${url} failed with HTTP ${response.status}.`);
  }

  const contentType = response.headers.get("content-type");
  if (contentType && !/^image\//i.test(contentType)) {
    throw validationError(`${url} returned "${contentType}", which is not an image.`);
  }

  const buffer = new Uint8Array(await response.arrayBuffer());
  assertImageSize(buffer.byteLength, url);

  return { base64: bytesToBase64(buffer), bytes: buffer.byteLength, contentType };
}

export const assetTools: ToolDefinition[] = [
  {
    name: "list_google_ads_assets",
    title: "List assets",
    description:
      "Lists creative assets in the account library — images, text assets and YouTube videos — with their ids, names and, for images, the dimensions and URL.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        type: {
          type: "string",
          enum: [...ASSET_TYPES],
          description: "Restrict to one asset type.",
        },
        name_contains: { type: "string", description: "Case-insensitive substring filter on the asset name." },
        limit: { type: "integer", description: "Maximum rows (1-1000, default 200)." },
      },
      required: ["customer_id"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const conditions: string[] = [];
      const type = str(args, "type", false);
      if (type) conditions.push(`asset.type = '${oneOf(type, ASSET_TYPES, "type")}'`);
      const nameContains = str(args, "name_contains", false);
      if (nameContains) conditions.push(`asset.name LIKE '%${nameContains.replace(/'/g, "")}%'`);

      const response = await searchGoogleAds(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken: await runtime.accessToken(),
        query: `
          SELECT asset.id, asset.name, asset.type, asset.final_urls,
                 asset.image_asset.file_size, asset.image_asset.mime_type,
                 asset.image_asset.full_size.width_pixels, asset.image_asset.full_size.height_pixels,
                 asset.image_asset.full_size.url,
                 asset.text_asset.text, asset.youtube_video_asset.youtube_video_id,
                 asset.youtube_video_asset.youtube_video_title
          FROM asset
          ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}
          ORDER BY asset.id DESC
          LIMIT ${limitOf(args, 200)}`,
        pageSize: limitOf(args, 200),
      });

      const assets = (response.results ?? []).map((row) => {
        const asset = row.asset ?? {};
        const image = asset.imageAsset;
        return {
          id: String(asset.id ?? ""),
          resource_name: `customers/${account.customerId}/assets/${asset.id ?? ""}`,
          name: asset.name ?? null,
          type: asset.type ?? null,
          final_urls: asset.finalUrls ?? [],
          image: image
            ? {
                mime_type: image.mimeType ?? null,
                file_size_bytes: Number(image.fileSize ?? 0),
                width: Number(image.fullSize?.widthPixels ?? 0),
                height: Number(image.fullSize?.heightPixels ?? 0),
                url: image.fullSize?.url ?? null,
              }
            : undefined,
          text: asset.textAsset?.text ?? undefined,
          youtube_video: asset.youtubeVideoAsset
            ? {
                id: asset.youtubeVideoAsset.youtubeVideoId ?? null,
                title: asset.youtubeVideoAsset.youtubeVideoTitle ?? null,
              }
            : undefined,
        };
      });

      return { customer_id: account.customerId, count: assets.length, assets };
    },
  },

  {
    name: "upload_google_ads_asset",
    title: "Upload an asset",
    description:
      "Adds a single asset to the account library: an image (from a public URL), a text asset, or a YouTube video. Uploading an asset does not put it in any ad — link it afterwards.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        type: { type: "string", enum: [...ASSET_TYPES], description: "Asset type to create." },
        name: { type: "string", description: "Asset name shown in the library. Required for IMAGE and YOUTUBE_VIDEO." },
        image_url: { type: "string", description: "Public URL of the image, for type IMAGE. Max 5 MB." },
        text: { type: "string", description: "Asset text, for type TEXT." },
        youtube_video_id: { type: "string", description: "YouTube video id, for type YOUTUBE_VIDEO." },
      },
      required: ["customer_id", "type"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const type = oneOf(str(args, "type"), ASSET_TYPES, "type");
      const name = str(args, "name", false);
      let create: Record<string, unknown>;
      let details: Record<string, unknown> = {};

      if (type === "IMAGE") {
        if (!name) throw validationError("name is required for an image asset.");
        const image = await fetchImageAsBase64(str(args, "image_url"));
        create = { name, type: "IMAGE", imageAsset: { data: image.base64 } };
        details = { bytes: image.bytes, content_type: image.contentType };
      } else if (type === "TEXT") {
        const text = str(args, "text");
        create = { type: "TEXT", textAsset: { text } };
        details = { text };
      } else {
        if (!name) throw validationError("name is required for a YouTube video asset.");
        const videoId = str(args, "youtube_video_id");
        create = { name, type: "YOUTUBE_VIDEO", youtubeVideoAsset: { youtubeVideoId: videoId } };
        details = { youtube_video_id: videoId };
      }

      const result = await mutate(runtime.env, account, await runtime.accessToken(), "assets", [{ create }]);
      runtime.recordResources(result.resourceNames);

      const resourceName = result.resourceNames[0] ?? "";

      return {
        customer_id: account.customerId,
        asset: {
          id: resourceName.split("/").pop() ?? "",
          resource_name: resourceName,
          type,
          name: name || null,
          ...details,
        },
      };
    },
  },

  {
    name: "create_google_ads_image_assets_from_urls",
    title: "Bulk-upload image assets from URLs",
    description:
      "Downloads a batch of images from public URLs (a cloud-storage share link, a CDN folder listing, your own site) and adds each one to the account asset library. Failures are reported per URL instead of aborting the batch.",
    risk: "MEDIUM",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        image_urls: {
          type: "array",
          items: { type: "string" },
          description: "Public http(s) URLs of the images. Each file must be under 5 MB. Max 20 per call.",
        },
        name_prefix: {
          type: "string",
          description: "Prefix for the generated asset names. Defaults to 'Imported'.",
        },
      },
      required: ["customer_id", "image_urls"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const urls = strArray(args, "image_urls");
      if (urls.length > 20) {
        throw validationError("Upload at most 20 images per call; split larger batches.");
      }

      const prefix = str(args, "name_prefix", false) || "Imported";
      const accessToken = await runtime.accessToken();

      const uploaded: Record<string, unknown>[] = [];
      const failed: Record<string, unknown>[] = [];

      for (const [index, url] of urls.entries()) {
        try {
          const image = await fetchImageAsBase64(url);
          const fileName = decodeURIComponent(new URL(url).pathname.split("/").pop() || `${index + 1}`);
          const name = `${prefix} ${fileName}`.slice(0, 120);

          const result = await mutate(runtime.env, account, accessToken, "assets", [
            { create: { name, type: "IMAGE", imageAsset: { data: image.base64 } } },
          ]);

          runtime.recordResources(result.resourceNames);
          uploaded.push({
            url,
            name,
            bytes: image.bytes,
            asset_id: (result.resourceNames[0] ?? "").split("/").pop() ?? "",
            resource_name: result.resourceNames[0] ?? null,
          });
        } catch (error) {
          failed.push({
            url,
            reason: error instanceof AppError ? error.message : "Upload failed.",
            code: error instanceof AppError ? error.code : "INTERNAL_ERROR",
          });
        }
      }

      return {
        customer_id: account.customerId,
        requested: urls.length,
        uploaded_count: uploaded.length,
        failed_count: failed.length,
        uploaded,
        failed,
      };
    },
  },
];
