#!/bin/sh
# Streams from the installed OBS into run.mjs's receiver, with OBS's own config
# kept in a throwaway folder so the real OBS settings are never touched.
#   ./obs.sh <name> "<query after mode=caller>" <receiver latency ms> [run.mjs options]
#   ./obs.sh obs-200-recv0 "&latency=200" 0
#   ./obs.sh obs-lossy-100 "&latency=100000" 0 --rtt 100 --loss 5
name=$1; query=$2; recv=$3; shift 3
cd "$(dirname "$0")"
H=$(mktemp -d); C="$H/Library/Application Support/obs-studio"; SRC="$PWD/source.mpegts"
mkdir -p "$C/basic/profiles/SRT_test" "$C/basic/scenes"
cat > "$C/global.ini" <<INI
[General]
EnableAutoUpdates=false
MacOSPermissionsDialogLastShown=1
[Locations]
Configuration=$H/Library/Application Support
SceneCollections=$H/Library/Application Support
Profiles=$H/Library/Application Support
PluginManagerSettings=$H/Library/Application Support
INI
cat > "$C/user.ini" <<INI
[General]
ConfirmOnExit=false
FirstRun=true
[BasicWindow]
WarnBeforeStartingStream=false
WarnBeforeStoppingStream=false
[Basic]
Profile=SRT test
ProfileDir=SRT_test
SceneCollection=SRT test
SceneCollectionFile=SRT_test.json
INI
cat > "$C/basic/profiles/SRT_test/basic.ini" <<INI
[General]
Name=SRT test
[Output]
Mode=Simple
[SimpleOutput]
VBitrate=6000
StreamEncoder=x264
Preset=veryfast
[Video]
BaseCX=1920
BaseCY=1080
OutputCX=1920
OutputCY=1080
FPSType=1
FPSInt=30
INI
echo "{\"type\":\"rtmp_custom\",\"settings\":{\"server\":\"srt://127.0.0.1:21100?mode=caller$query\",\"key\":\"\"}}" > "$C/basic/profiles/SRT_test/service.json"
cat > "$C/basic/scenes/SRT_test.json" <<JSON
{"name":"SRT test","current_scene":"Scene","current_program_scene":"Scene","scene_order":[{"name":"Scene"}],
"sources":[
 {"id":"scene","versioned_id":"scene","name":"Scene","settings":{"id_counter":1,"items":[{"name":"Clip","visible":true,"id":1,"pos":{"x":0,"y":0},"scale":{"x":1,"y":1},"align":5}]}},
 {"id":"ffmpeg_source","versioned_id":"ffmpeg_source","name":"Clip","settings":{"local_file":"$SRC","is_local_file":true,"looping":true}}
]}
JSON
node run.mjs --sender obs --port 21100 --recv-latency "$recv" --send-latency "$query" --duration 20 --out "results/units/$name.json" "$@" &
RP=$!; sleep 1
CFFIXED_USER_HOME="$H" HOME="$H" /Applications/OBS.app/Contents/MacOS/OBS --multi --disable-updater \
  --disable-missing-files-check --profile "SRT test" --collection "SRT test" --startstreaming >/dev/null 2>&1 &
OP=$!; wait $RP; kill $OP; sleep 3; kill -9 $OP 2>/dev/null
grep -h -E "OBS [0-9]|libsrt version|retransmitted|dropped \\[" "$C"/logs/* | head -4
rm -rf "$H"
