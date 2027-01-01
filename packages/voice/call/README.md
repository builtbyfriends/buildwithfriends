# The call program (`packages/voice/call`)

One process per voice call. It opens the microphone and speakers, joins through the signaling gateway, and moves encrypted sound to and from the audio server with the [headless client](../client). The desktop app starts it and links none of its libraries (libopus, libsodium and the system's audio). `script/release-mac.ts` puts it in the Mac app as `voice-helper`.

```sh
sudo apt-get install cmake libpulse-dev   # Linux
brew install cmake                        # macOS
packages/voice/client/tools/build-libs.sh # also needs cargo; does nothing the second time
cd packages/voice/call
blood build voice.call.main -o voice-helper
```

The app writes one JSON object per line to its standard input, and closing the pipe ends the call:

| `action`         | Fields                                                                                        |
| ---------------- | --------------------------------------------------------------------------------------------- |
| `join`           | `url` and `token` from `/api/voice/token`, `tenant`, `channel`, `person`, `muted`, `deafened` |
| `mute`, `deafen` | `on`                                                                                          |
| `leave`          |                                                                                               |

It answers one JSON object per line:

| `kind`                      | Meaning                                                                                |
| --------------------------- | -------------------------------------------------------------------------------------- |
| `connected`, `reconnecting` | Whether the audio server answers us                                                    |
| `speaking`                  | `on`: our own voice is loud enough to be sent                                          |
| `person`                    | `person`: someone else in the room. `on`: they talk. `muted`: they are muted           |
| `microphone`, `speakers`    | `on`: whether the device works. Said only when that changes, and both start as working |
| `expired`                   | The gateway wants a new token. Get one and start again                                 |
| `failed`                    | `note` says why. The program ends                                                      |

Sound is encrypted between each person and our servers with a key for the room, which the gateway makes and sends over TLS. Our servers could read it; end-to-end encryption is a separate step. The packet's SSRC, timestamp and sequence number make the nonce, so a client whose counters start again must have a new SSRC: `VoiceClient.join` may only be called with one, and the gateway hands one out on every fresh join.

Echo cancellation is the system's: the voice processing unit on macOS, and PulseAudio's `echo-cancel` filter on Linux where the sound server has it. There is no Windows version yet.
