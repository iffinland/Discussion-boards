import { version } from '../../../package.json';

const Footer = () => {
  return (
    <footer className="bg-forum-footer border-brand-primary border-t">
      <div className="text-ui-muted mx-auto max-w-6xl px-6 py-6 text-center text-sm">
        Discussion Boards - Since 2026 | App version {version}
      </div>
    </footer>
  );
};

export default Footer;
