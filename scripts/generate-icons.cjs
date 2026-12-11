// Use the project's Electron renderer to rasterize the same SVG as the sidebar.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const icons = path.resolve(__dirname, '../assets/icons');

function encodeIco(pngBuffers, sizes) {
  const count = pngBuffers.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // ICON
  header.writeUInt16LE(count, 4);

  const entries = [];
  let offset = 6 + count * 16;
  for (let i = 0; i < count; i++) {
    const size = sizes[i];
    const png = pngBuffers[i];
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += png.length;
    entries.push(entry);
  }
  return Buffer.concat([header, ...entries, ...pngBuffers]);
}


app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false });
  await win.loadURL('about:blank');
  const svg = fs.readFileSync(path.join(icons, 'soto.svg'), 'utf8');
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const render = async (size, active = false) => {
    const fg = active ? '#000' : '#fff';
    const bg = active ? '#fff' : '#000';
    const mark = svg.replace('#000', fg).replace('<svg ', '<svg x="11" y="11" width="106" height="106" ');
    const source = '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 128 128">' +
      '<rect width="128" height="128" rx="29" fill="' + bg + '"/>' + mark + '</svg>';
    const data = await win.webContents.executeJavaScript(`(async () => {
      const image = new Image();
      image.src = ${JSON.stringify('data:image/svg+xml,' + encodeURIComponent(source))};
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = ${size};
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(image, 0, 0, ${size}, ${size});
      return canvas.toDataURL().split(',')[1];
    })()`);
    return Buffer.from(data, 'base64');
  };
  const images = await Promise.all(sizes.map(size => render(size)));
  const write = (name, data) => fs.writeFileSync(path.join(icons, name), data);
  write('app.ico', encodeIco(images, sizes));
  write('app.png', images.at(-1));
  write('tray-16.png', images[0]);
  write('tray.png', images[2]);
  write('tray-active.png', await render(32, true));
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
