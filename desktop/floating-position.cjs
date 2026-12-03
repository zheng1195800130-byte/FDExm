'use strict';

const BALL_WINDOW_SIZE = 76;
const BALL_DIAMETER = 58;

function ballShape(bounds = { x: 0, y: 0, width: BALL_WINDOW_SIZE, height: BALL_WINDOW_SIZE }, content = bounds) {
  const radius = Math.min(content.width, content.height) * BALL_DIAMETER / BALL_WINDOW_SIZE / 2;
  const centerX = content.x - bounds.x + content.width / 2;
  const centerY = content.y - bounds.y + content.height / 2;
  const shape = [];
  for (let y = Math.floor(centerY - radius); y < Math.ceil(centerY + radius); y++) {
    const dy = y + 0.5 - centerY;
    if (Math.abs(dy) >= radius) continue;
    const half = Math.sqrt(radius ** 2 - dy ** 2);
    const x = Math.round(centerX - half);
    const width = Math.round(centerX + half) - x;
    if (width > 0) shape.push({ x, y, width, height: 1 });
  }
  return shape;
}

function fitPosition(bounds, area) {
  return {
    x: Math.round(Math.max(area.x, Math.min(bounds.x, area.x + area.width - bounds.width))),
    y: Math.round(Math.max(area.y, Math.min(bounds.y, area.y + area.height - bounds.height)))
  };
}

function dragPosition(origin, start, pointer) {
  return { x: origin.x + pointer.x - start.x, y: origin.y + pointer.y - start.y };
}

module.exports = { BALL_WINDOW_SIZE, ballShape, fitPosition, dragPosition };
