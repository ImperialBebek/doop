import journal from './meta/_journal.json';
import m0000 from './0000_frames.sql';
import m0001 from './0001_frame_rotation.sql';
import m0002 from './0002_canvas_content.sql';
import m0003 from './0003_write_requests.sql';
import m0004 from './0004_streams.sql';
import m0005 from './0005_browser_edits.sql';
import m0006 from './0006_property_edits.sql';
import m0007 from './0007_property_inverse.sql';
import m0008 from './0008_property_history.sql';
import m0009 from './0009_frame_digests.sql';
import m0010 from './0010_component_dependencies.sql';

  export default {
    journal,
    migrations: {
      m0000,
m0001,
m0002,
m0003,
m0004,
m0005,
m0006,
m0007,
m0008,
m0009,
m0010
    }
  }
  