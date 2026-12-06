# pi-scalerouter-image

A [pi](https://github.com/earendil-works/pi-coding-agent) extension that adds image generation through [ScaleRouter](https://scalerouter.net).

It registers one tool (`image_generate`) and one slash command (`/image-gen`). Files are downloaded from ScaleRouter's WebP URLs, converted with `sharp` to the format you pick, and saved to a folder of your choice.

![Demo: a black cat leaping across a Japanese rooftop at dusk, generated with gpt-image-2.5](docs/demo-sm.webp)

## Setup

Install as a pi package:

```bash
pi install git:github.com/Confiac1563/pi-scalerouter-image
```

Or from npm (once published):

```bash
pi install npm:pi-scalerouter-image
```

Export your ScaleRouter key before starting pi:

```bash
export SCALEROUTER_API_KEY=sk-sr-...
export PI_IMAGE_OUTPUT_DIR=C:\\Users\\you\\Pictures\\Pi-Image   # optional
```

## Usage

Ask pi to make an image and the tool kicks in on its own:

> Generate a fox running through a snowy field.

Or run `/image-gen` in the chat to get a wizard that walks through model, prompt, resolution, and file type.

### Models

| Model | Language | Sizes |
|-------|----------|-------|
| `flux-1-dev` | English only | 1024×1024 |
| `gpt-image-2.5` | Vietnamese / English | 1254×1254, 1024×1536, 1536×1024, 1448×1086, 1672×941 |
| `qwen-image-2-1` | Vietnamese / English | 512x512 to 1280x704 |
| `z-image-turbo` | Vietnamese / English | 1024x1024, 1280x720 |
| `krea-2` | Vietnamese / English | 512x512 to 2048x2048 |

Reference images are supported for `gpt-image-2.5` and `qwen-image-2-1` (up to 10).

### Output formats

`png`, `jpeg`, `webp`, `avif`, `heif`, `heic`, `raw`

## Notes

- ScaleRouter returns WebP URLs, so the provider silently picks the closest supported aspect ratio for some models. The wizard shows the *actual* dimensions you'll get.
- Output files land in `~/Pictures/Pi-Image/` by default. Set `PI_IMAGE_OUTPUT_DIR` to override.
- Rate limits (429/502/503/504) are retried automatically with a short backoff.

## License

[MIT](LICENSE)
