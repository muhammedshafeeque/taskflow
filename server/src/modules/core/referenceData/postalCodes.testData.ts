/** Test data for AUT-260: GeoNames rows and a zip archive built the way GeoNames ships it. */
import { deflateRawSync } from 'node:zlib';

/** A zip archive as GeoNames ships it: deflated entries, a central directory and its end record. */
export function makeZip(files: Array<{ name: string; text: string; store?: boolean }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const raw = Buffer.from(f.text, 'utf8');
    const data = f.store ? raw : deflateRawSync(raw);
    const name = Buffer.from(f.name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(f.store ? 0 : 8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(f.store ? 0 : 8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

export const INDIA_SAMPLE = [
  'IN\t679329\tNilambur\tKerala\t13\tMalappuram\t558\tNilambur\t5584\t11.2764\t76.2258\t4',
  'IN\t679329\tChandakkunnu\tKerala\t13\tMalappuram\t558\tNilambur\t5584\t11.28\t76.23\t4',
  'IN\t110001\tConnaught Place\tDelhi\t07\tCentral Delhi\t\t\t\t28.6315\t77.2167\t4',
  'IN\t560001\tBangalore G.P.O.\tKarnataka\t19\tBangalore\t\t\t\t12.97\t77.59\t4',
].join('\n');
