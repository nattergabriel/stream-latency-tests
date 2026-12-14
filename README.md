# Stream latency tests

The scripts behind two posts on the Quicly blog. Each one measures something people argue about in forums, on one laptop, with free tools, so you can run it yourself and check our numbers.

- `hls-delay/`: how far an HLS live stream runs behind the clock, and which settings change it. Post: [Why your live stream is 10 to 20 seconds behind](https://quicly.live/blog/why-is-my-stream-delayed).
- `srt-latency/`: what the SRT latency value does over a bad connection, and which unit OBS and ffmpeg expect. Post: [SRT latency in OBS, vMix and ffmpeg: what to set](https://quicly.live/blog/srt-latency).

The raw results of our runs are in each folder's `results/`. Both tests ran on an Apple M1 MacBook Pro with macOS; paths in the scripts assume Homebrew on a Mac.

## HLS delay

ffmpeg makes a test picture and stamps the time each frame was made into it, as a row of black and white blocks. x264 encodes it, ffmpeg cuts it into HLS segments, a local server serves them, and Chromium plays them with hls.js at its default settings. For every frame on screen the page reads the blocks back and compares them with the clock. Sender and player share one machine and one clock, so there is no network in the number: what is left is the encoder, the segments and the player's buffer.

Needs Node and ffmpeg.

```bash
cd hls-delay
npm install
npx playwright install chromium
node measure.mjs              # every setup, three runs each
node measure.mjs seg2-gop2    # one setup
```

The setups are named by segment length and keyframe interval in seconds (`seg6-gop2` is 6-second segments with a keyframe every 2 seconds). `-zerolatency` tunes x264 for low delay, and `-stall` cuts the player's connection for 8 seconds once. Results go to `results/<setup>-run<n>.json`, with the medians in `results/summary.json`.

`measure-quicly.mjs` measures Quicly's public phone test (https://app.quicly.live/try) with the same clock blocks: one browser page publishes the clock picture, a second page plays it. That one goes over the internet.

## SRT latency

A sender (ffmpeg, OBS or `srt-live-transmit`) calls through a small UDP relay that adds delay and drops packets at random, to an `srt-live-transmit` listener. The relay notes when each video packet first reaches it, a tap notes when it comes out of the receiver, and every packet that never comes out counts as lost for good. The same seed gives the same losses again.

Needs Node, an ffmpeg with SRT (`brew install ffmpeg-full`, the plain `ffmpeg` formula has no SRT) and the SRT tools (`brew install srt`). OBS only for `obs.sh`.

```bash
cd srt-latency
./source.sh                   # writes the 75 s test stream, source.mpegts
node run.mjs --rtt 100 --loss 2 --latency 400 --seed 1 --out results/test.json
node grid.mjs all             # the whole grid from the post, skips runs that have a result
node summary.mjs              # medians per setup as a Markdown table
```

`--latency` is in milliseconds and set on both ends (`run.mjs` passes it to ffmpeg in microseconds). `--send-latency` passes a raw value to the sender, to test the units. `--burst 300` adds a 300 ms outage every 10 seconds on top of `--loss`.

`obs.sh` streams from the installed OBS into the same receiver, with OBS's config in a throwaway folder so your own OBS settings stay untouched.

## What the tests do not cover

A laptop with a software encoder is not a broadcast truck, and a simulated relay is not a real network. The HLS test has no CDN and no internet in it. The SRT test simulates loss and drop-outs, not every kind of bad link. The posts say the same.

## License

MIT. See `LICENSE`.
