import * as fs from 'fs';
import * as path from 'path';

describe('Static Assets (EJS views)', () => {
    const headPath = path.join(__dirname, '../views/partials/head.ejs');
    const headContent = fs.readFileSync(headPath, 'utf8');

    it('should include the Umami analytics script with a website-id', () => {
        // The website ID is passed as a template local; the partial renders it.
        expect(headContent).toContain('data-website-id="<%= umamiWebsiteId %>"');
    });

    it('should contain the correct favicon link', () => {
        expect(headContent).toContain('<link rel="icon" type="image/png" href="/favicon.png">');
    });

    it('should render the light-theme stylesheet', () => {
        expect(headContent).toContain('/css/style.css');
    });
});
