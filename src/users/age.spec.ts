import { assertAdult } from './age';

describe('Minimum age', () => {
  const now = new Date('2026-12-30T12:00:00.000Z');
  const tooYoung = 'You must be at least 18 years old to use Vox Fans.';

  it.each(['2008-12-30', '2000-02-29', '1950-01-01', '2000-01-01T00:00:00.000Z'])('accepts %s', value => {
    expect(() => assertAdult(value, now)).not.toThrow();
  });

  it('accepts an 18th birthday that has already started further east', () => {
    expect(() => assertAdult('2008-12-31', now)).not.toThrow();
    expect(() => assertAdult('2008-12-31', new Date('2026-12-30T09:00:00.000Z'))).toThrow(tooYoung);
  });

  it.each(['2009-01-01', '2015-06-01'])('refuses %s', value => {
    expect(() => assertAdult(value, now)).toThrow(tooYoung);
  });

  it.each(['2001-02-30', '2027-05-01', '1800-01-01', '01/02/2000', '', null, 5])('refuses the invalid date %s', value => {
    expect(() => assertAdult(value, now)).toThrow('Enter a valid birth date.');
  });
});
