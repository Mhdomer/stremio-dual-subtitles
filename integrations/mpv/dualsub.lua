local mp = require 'mp'
local utils = require 'mp.utils'

local in_flight = false

local function get_sidecar_srt(video_path)
  local base = video_path:gsub('%.[^./\\]+$', '')
  return base .. '.ara.ind.srt'
end

local function resolve_dualsub_bin()
  local home = os.getenv('HOME') or ''
  local local_bin = home .. '/.local/bin/dualsub'
  if utils.file_info(local_bin) then
    return local_bin
  end
  return 'dualsub'
end

local function fetch_dual_subtitles()
  if in_flight then
    mp.osd_message('DualSub: Already fetching subtitles...', 2)
    return
  end

  local raw_path = mp.get_property('path')
  if not raw_path or raw_path:match('^https?://') or raw_path:match('^edl://') then
    mp.osd_message('DualSub: Works on local video files (use Stremio or browser extension for streams).', 3)
    return
  end

  local working_dir = mp.get_property('working-directory') or ''
  local video_path = utils.join_path(working_dir, raw_path)
  local srt_path = get_sidecar_srt(video_path)
  local bin = resolve_dualsub_bin()

  in_flight = true
  mp.osd_message('DualSub: Fetching & syncing Arabic + Indonesian...', 4)

  mp.command_native_async({
    name = 'subprocess',
    playback_only = false,
    capture_stdout = true,
    capture_stderr = true,
    args = { bin, '-V', video_path, '-o', srt_path }
  }, function(success, result, err)
    in_flight = false
    if not success or not result or result.status ~= 0 then
      local msg = (result and result.stderr and result.stderr ~= '') and result.stderr or (err or 'unknown error')
      mp.msg.error('DualSub failed: ' .. msg)
      mp.osd_message('DualSub: Failed to fetch dual subtitles (check terminal logs).', 4)
      return
    end

    if utils.file_info(srt_path) then
      mp.commandv('sub-add', srt_path, 'select')
      mp.osd_message('DualSub: Loaded synced Arabic + Indonesian subtitles!', 3)
    else
      mp.osd_message('DualSub: No matching dual subtitle found.', 3)
    end
  end)
end

mp.add_key_binding('Ctrl+Shift+d', 'dualsub-fetch', fetch_dual_subtitles)
