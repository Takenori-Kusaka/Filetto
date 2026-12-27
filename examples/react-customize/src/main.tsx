import { createRoot } from 'react-dom/client';
import { App } from './App';
import './app.css';

const container = document.getElementById('app');
if (container !== null) createRoot(container).render(<App />);
