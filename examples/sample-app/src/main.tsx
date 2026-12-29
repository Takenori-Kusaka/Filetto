import { createRoot } from 'react-dom/client';
import './app.css';
import { Explorer } from './Explorer';

const container = document.getElementById('app');
if (container !== null) createRoot(container).render(<Explorer />);
