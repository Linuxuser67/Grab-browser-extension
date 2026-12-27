const assert = require("node:assert/strict");
const { test } = require("node:test");
const { selectCapturableVideo } = require("../content.js");

function makeVideo({
  url,
  width = 640,
  height = 360,
  paused = false,
  ended = false,
  capturable = true,
} = {}) {
  const video = {
    tagName: "VIDEO",
    currentSrc: url,
    src: url,
    videoWidth: width,
    videoHeight: height,
    paused,
    ended,
    getBoundingClientRect() {
      return { width, height };
    },
    querySelectorAll() {
      return [];
    },
  };
  if (capturable) {
    video.captureStream = () => ({ getVideoTracks: () => [{ kind: "video" }] });
  }
  return video;
}

function makeDocument(videos) {
  return {
    querySelectorAll(selector) {
      if (selector === "video") return videos;
      return [];
    },
  };
}

test("selectCapturableVideo prefers the active player selected by its source URL", () => {
  const paused = makeVideo({ url: "https://cdn.example.test/paused.mp4", paused: true });
  const large = makeVideo({ url: "blob:https://player.example/large", width: 1920, height: 1080 });
  const clicked = makeVideo({ url: "blob:https://player.example/clicked", width: 640, height: 360 });

  assert.equal(
    selectCapturableVideo(makeDocument([paused, large, clicked]), clicked.currentSrc),
    clicked,
  );
});

test("selectCapturableVideo falls back to the largest capturable active video", () => {
  const small = makeVideo({ url: "https://cdn.example.test/small.mp4", width: 320, height: 180 });
  const large = makeVideo({ url: "https://cdn.example.test/large.mp4", width: 1280, height: 720 });
  const unsupported = makeVideo({ url: "https://cdn.example.test/no-capture.mp4", capturable: false });

  assert.equal(
    selectCapturableVideo(makeDocument([small, large, unsupported]), "blob:https://player.example/not-found"),
    large,
  );
});

test("selectCapturableVideo rejects paused, ended, undersized and non-capturable videos", () => {
  const videos = [
    makeVideo({ url: "https://cdn.example.test/paused.mp4", paused: true }),
    makeVideo({ url: "https://cdn.example.test/ended.mp4", ended: true }),
    makeVideo({ url: "https://cdn.example.test/tiny.mp4", width: 80, height: 60 }),
    makeVideo({ url: "https://cdn.example.test/no-capture.mp4", capturable: false }),
  ];

  assert.equal(selectCapturableVideo(makeDocument(videos)), null);
});
