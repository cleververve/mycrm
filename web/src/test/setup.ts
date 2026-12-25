// `findBy…` и `waitFor` ждут пять секунд, а не одну: на занятом компьютере первая отрисовка таблицы в секунду не укладывается.
import { configure } from '@testing-library/dom';

configure({ asyncUtilTimeout: 5000 });
