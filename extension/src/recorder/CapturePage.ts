/** Browser-owned capture keeps device previews and recorded tracks in agreement. */
export function capturePage(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Scrimba Recorder</title>
  <style>
    * { box-sizing: border-box; }
    body { background: #181b22; color: #eef1f7; font: 16px system-ui, sans-serif; margin: 0; padding: 32px 20px; }
    main { max-width: 720px; margin: auto; }
    h1 { margin-bottom: 8px; }
    p { color: #abb5c7; line-height: 1.5; }
    .previews { display: flex; gap: 20px; margin: 24px 0; }
    .camera { flex: 1; position: relative; background: #080b10; border-radius: 12px; overflow: hidden; aspect-ratio: 4 / 3; }
    video { width: 100%; height: 100%; object-fit: contain; transform: scaleX(-1); }
    #cameraPlaceholder { position: absolute; inset: 0; display: grid; place-items: center; color: #abb5c7; }
    .audio { width: 110px; background: #222733; border-radius: 12px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; }
    .meter { width: 26px; height: 160px; background: #10141c; border-radius: 6px; overflow: hidden; display: flex; align-items: end; }
    #amplitude { width: 100%; height: 0%; background: linear-gradient(to top, #4ddcb0, #eac85e 80%, #f27878); transition: height 60ms linear; }
    #audioLabel { font-size: 13px; color: #abb5c7; }
    .controls { display: flex; flex-wrap: wrap; gap: 24px; }
    label { display: flex; gap: 10px; align-items: center; cursor: pointer; }
    input { width: 20px; height: 20px; accent-color: #65dab6; }
    button { border: 0; border-radius: 8px; padding: 13px 24px; font: inherit; cursor: pointer; background: #65dab6; color: #10221d; margin: 20px 10px 0 0; }
    button:disabled { opacity: .5; cursor: default; }
    #stopBtn { background: #f27878; color: #211014; }
    #status { min-height: 3em; color: #65dab6; }
    #status[data-error="true"] { color: #ff9f9f; }
    [hidden] { display: none !important; }
  </style>
</head>
<body>
<main>
  <h1>Scrimba Recorder</h1>
  <p>Share your screen to record the lesson. Add your camera and microphone below, and check their live previews before starting.</p>
  <div class="previews">
    <div class="camera">
      <video id="cameraPreview" muted autoplay playsinline></video>
      <div id="cameraPlaceholder">Camera off</div>
    </div>
    <div class="audio">
      <span>Microphone</span>
      <div class="meter" role="meter" aria-label="Microphone amplitude" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><div id="amplitude"></div></div>
      <span id="audioLabel">Off</span>
    </div>
  </div>
  <div class="controls">
    <label><input id="videoToggle" type="checkbox"> Record camera video</label>
    <label><input id="audioToggle" type="checkbox"> Record microphone audio</label>
  </div>
  <p>Camera video enables audio too. Turning audio off also turns the camera off. You can change both while recording; disabled feeds become a blank camera frame or silence.</p>
  <button id="startBtn">Start recording</button>
  <button id="stopBtn" hidden>Stop recording</button>
  <div id="status" role="status" aria-live="polite"></div>
</main>
<script>
  const videoToggle = document.getElementById('videoToggle');
  const audioToggle = document.getElementById('audioToggle');
  const preview = document.getElementById('cameraPreview');
  const placeholder = document.getElementById('cameraPlaceholder');
  const amplitude = document.getElementById('amplitude');
  const meter = document.querySelector('[role="meter"]');
  const audioLabel = document.getElementById('audioLabel');
  const startBtn = document.getElementById('startBtn');
  const stopBtn = document.getElementById('stopBtn');
  const status = document.getElementById('status');
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 480;
  const drawing = canvas.getContext('2d');
  let camera, microphone, display, canvasStream;
  let audioContext, destination, analyser, microphoneSource, silence;
  let drawTimer, meterFrame;
  let recording = false, starting = false, finished = false, saved = false, stopping;
  let recordingStartedAt = 0;
  let usedAudio = false, usedVideo = false, captureError;
  let recorders = [], recorderStops = [], uploadQueue = Promise.resolve();

  function message(text, error = false) {
    status.textContent = text;
    status.dataset.error = String(error);
  }

  async function prepareAudio() {
    if (!audioContext) {
      audioContext = new AudioContext();
      destination = audioContext.createMediaStreamDestination();
      analyser = audioContext.createAnalyser();
      analyser.fftSize = 1024;
      // A silent source keeps a continuous audio timeline even when the mic is off.
      silence = audioContext.createOscillator();
      const silentGain = audioContext.createGain();
      silentGain.gain.value = 0;
      silence.connect(silentGain).connect(destination);
      silence.start();
    }
    await audioContext.resume();
  }

  function refreshControls() {
    videoToggle.checked = !!camera;
    audioToggle.checked = !!microphone;
    placeholder.hidden = !!camera;
    audioLabel.textContent = microphone ? 'Live' : 'Off';
    if (!microphone) {
      amplitude.style.height = '0%';
      meter.setAttribute('aria-valuenow', '0');
    }
  }

  function drawCamera() {
    drawing.fillStyle = '#080b10';
    drawing.fillRect(0, 0, canvas.width, canvas.height);
    if (camera && preview.readyState >= 2) {
      const scale = Math.min(canvas.width / preview.videoWidth, canvas.height / preview.videoHeight);
      const w = preview.videoWidth * scale, h = preview.videoHeight * scale;
      drawing.drawImage(preview, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
    } else {
      drawing.fillStyle = '#abb5c7';
      drawing.font = '24px sans-serif';
      drawing.textAlign = 'center';
      drawing.fillText('Camera off', canvas.width / 2, canvas.height / 2);
    }
  }

  function updateMeter() {
    if (microphone && analyser) {
      const samples = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(samples);
      const rms = Math.sqrt(samples.reduce((sum, n) => sum + n * n, 0) / samples.length);
      const level = Math.min(100, Math.round(rms * 300));
      amplitude.style.height = level + '%';
      meter.setAttribute('aria-valuenow', String(level));
    }
    meterFrame = requestAnimationFrame(updateMeter);
  }
  updateMeter();

  function disableCamera() {
    if (camera) camera.getTracks().forEach(track => track.stop());
    camera = undefined;
    preview.srcObject = null;
    drawCamera();
  }

  function disableMicrophone() {
    if (microphoneSource) microphoneSource.disconnect();
    microphoneSource = undefined;
    if (microphone) microphone.getTracks().forEach(track => track.stop());
    microphone = undefined;
  }

  async function setDevices(wantVideo, wantAudio) {
    videoToggle.disabled = audioToggle.disabled = startBtn.disabled = true;
    let acquired;
    try {
      if (wantAudio) await prepareAudio();
      const needVideo = wantVideo && !camera;
      const needAudio = wantAudio && !microphone;
      if (needVideo || needAudio) {
        acquired = await navigator.mediaDevices.getUserMedia({
          video: needVideo ? { width: 640, height: 480, frameRate: 30 } : false,
          audio: needAudio ? { echoCancellation: true, noiseSuppression: true } : false
        });
        if (finished || stopping) { acquired.getTracks().forEach(track => track.stop()); return; }
        if (needAudio) {
          microphone = new MediaStream(acquired.getAudioTracks());
          microphoneSource = audioContext.createMediaStreamSource(microphone);
          microphoneSource.connect(destination);
          microphoneSource.connect(analyser);
          if (recording) usedAudio = true;
          microphone.getAudioTracks()[0].onended = () => {
            disableCamera(); disableMicrophone(); refreshControls();
            message('Microphone disconnected. Camera and audio are off.', true);
          };
        }
        if (needVideo) {
          camera = new MediaStream(acquired.getVideoTracks());
          preview.srcObject = camera;
          if (recording) usedVideo = true;
          await preview.play();
          camera.getVideoTracks()[0].onended = () => {
            disableCamera(); refreshControls(); message('Camera disconnected. Audio is still enabled.', true);
          };
        }
      }
      if (!wantVideo) disableCamera();
      if (!wantAudio) disableMicrophone();
      if (recording) {
        usedVideo ||= !!camera;
        usedAudio ||= !!microphone;
      }
      message(recording ? 'Recording. You can change the camera and microphone at any time.' : 'Ready to record.');
    } catch (error) {
      if (acquired) acquired.getTracks().forEach(track => track.stop());
      if (camera && camera.getVideoTracks()[0].readyState === 'ended') disableCamera();
      if (microphone && microphone.getAudioTracks()[0].readyState === 'ended') disableMicrophone();
      message('Could not enable the selected devices: ' + error.message, true);
    } finally {
      refreshControls();
      videoToggle.disabled = audioToggle.disabled = !!stopping || finished;
      startBtn.disabled = recording || starting || !!stopping || finished;
    }
  }

  videoToggle.addEventListener('change', () => setDevices(videoToggle.checked, videoToggle.checked || audioToggle.checked));
  audioToggle.addEventListener('change', () => setDevices(audioToggle.checked && videoToggle.checked, audioToggle.checked));

  async function post(url, body) {
    const response = await fetch(url, { method: 'POST', body });
    if (!response.ok) throw new Error('Upload failed: ' + response.status);
    return response;
  }

  function createRecorder(stream, kind) {
    const candidates = kind === 'audio' ? ['audio/webm;codecs=opus', 'audio/webm'] : ['video/webm;codecs=vp8', 'video/webm'];
    const mimeType = candidates.find(type => MediaRecorder.isTypeSupported(type));
    if (!mimeType) throw new Error('This browser cannot record ' + kind + ' as WebM. Try Chrome or Firefox.');
    const recorder = new MediaRecorder(stream, { mimeType });
    recorder.addEventListener('dataavailable', event => {
      if (event.data.size) {
        uploadQueue = uploadQueue.then(() => post('/chunk/' + kind, event.data)).catch(error => {
          captureError = error;
          message('Recording upload failed. Stop and retry: ' + error.message, true);
        });
      }
    });
    recorder.addEventListener('error', event => {
      captureError = event.error || new Error('Media recorder failed');
      void finish();
    });
    recorders.push(recorder);
  }

  function releaseDevices() {
    clearInterval(drawTimer);
    cancelAnimationFrame(meterFrame);
    disableCamera(); disableMicrophone();
    if (display) display.getTracks().forEach(track => track.stop());
    if (canvasStream) canvasStream.getTracks().forEach(track => track.stop());
    if (silence) silence.stop();
    if (audioContext) void audioContext.close();
    refreshControls();
  }

  async function finish() {
    if (stopping) return stopping;
    stopping = (async () => {
      finished = true;
      const durationMs = recordingStartedAt ? performance.now() - recordingStartedAt : 0;
      startBtn.disabled = stopBtn.disabled = videoToggle.disabled = audioToggle.disabled = true;
      message('Saving recording… Keep this window open until saving finishes.');
      recorders.forEach(recorder => { if (recorder.state !== 'inactive') recorder.stop(); });
      await Promise.all(recorderStops);
      await uploadQueue;
      releaseDevices();
      try {
        await post('/finished', JSON.stringify({ audio: usedAudio, video: usedVideo, durationMs, error: captureError?.message }));
        saved = true;
        message(captureError ? 'Recording could not be saved completely: ' + captureError.message : 'Recording captured. VS Code is finalizing the lesson. You can close this window.', !!captureError);
      } catch (error) { message('Could not finish saving: ' + error.message + '. Keep this window open.', true); }
      recording = false;
      controls.close();
    })();
    return stopping;
  }

  startBtn.addEventListener('click', async () => {
    if (starting || recording || finished) return;
    starting = true;
    startBtn.disabled = videoToggle.disabled = audioToggle.disabled = true;
    try {
      // Call from the click gesture, before awaiting other setup (browser requirement).
      display = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false });
      if (finished) { display.getTracks().forEach(track => track.stop()); return; }
      await prepareAudio();
      drawCamera();
      canvasStream = canvas.captureStream(30);
      // Timers continue drawing when this browser window is in the background.
      drawTimer = setInterval(drawCamera, 1000 / 30);
      createRecorder(display, 'screen');
      createRecorder(canvasStream, 'webcam');
      createRecorder(destination.stream, 'audio');
      usedAudio = !!microphone; usedVideo = !!camera;
      for (let count = 3; count > 0; count--) {
        if (finished) return;
        message('Starting in ' + count + '… Return to your lesson project.');
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      if (finished) return;
      recordingStartedAt = performance.now();
      recorders.forEach(recorder => {
        recorder.start(1000);
        recorderStops.push(new Promise(resolve => recorder.addEventListener('stop', resolve, { once: true })));
      });
      recording = true;
      await post('/started');
      startBtn.hidden = true;
      stopBtn.hidden = false;
      videoToggle.disabled = audioToggle.disabled = false;
      message('Recording. Return to VS Code when ready. Camera and microphone controls remain available here.');
      display.getVideoTracks()[0].onended = () => void finish();
    } catch (error) {
      if (recorders.length) { captureError = error; void finish(); }
      else {
        if (display) display.getTracks().forEach(track => track.stop());
        clearInterval(drawTimer);
        if (canvasStream) canvasStream.getTracks().forEach(track => track.stop());
        startBtn.disabled = videoToggle.disabled = audioToggle.disabled = false;
        message('Could not start recording: ' + error.message, true);
      }
    } finally { starting = false; }
  });
  stopBtn.addEventListener('click', () => void finish());
  const controls = new EventSource('/events');
  controls.addEventListener('stop', () => void finish());
  window.addEventListener('beforeunload', event => {
    if (!saved && (recording || starting || stopping)) { event.preventDefault(); event.returnValue = ''; }
  });
  drawCamera();
</script>
</body>
</html>`;
}
