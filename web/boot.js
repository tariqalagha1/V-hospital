// External bootstrap: the page is served with script-src 'self', so an inline module would be blocked.
import { wireDepartments, openDepartment } from './departments.js';

wireDepartments();
window.vhDepartments = { wireDepartments, openDepartment };
